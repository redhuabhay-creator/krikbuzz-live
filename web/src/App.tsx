import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

interface Score {
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
}
interface Match {
  id: string;
  teams: { home: string; away: string };
  status: string;
  cycle: number;
  innings?: number;
  battingTeam?: string;
  lastSeq: number;
  currentOver: number | null;
  currentOverStatus: string | null;
  score: Score;
}
interface Ball {
  type: 'ball';
  id?: string;
  matchId?: string;
  seq: number;
  cycle: number;
  innings: number;
  over: number;
  legalBallNo: number | null;
  batter: string;
  bowler: string;
  batterRuns: number;
  extras: number;
  totalRuns: number;
  extraType: string | null;
  isLegal: boolean;
  wicket: boolean;
  wicketKind: string | null;
  dismissedPlayer: string | null;
  eventTime?: string;
  commentary?: string | null;
}
interface FanUser { id: string; name: string; email: string; role: 'fan' | 'admin' }
interface ChatMessage {
  type: 'chat';
  id: string;
  matchId: string;
  user: { id: string; name: string };
  text: string;
  createdAt: string;
}
interface CommentaryMessage { type: 'commentary'; seq: number; text: string; ballId: string }
type Connection = 'connecting' | 'live' | 'reconnecting' | 'offline';

const API_BASE = import.meta.env.VITE_API_BASE_URL ?? '';
const MAX_FEED_ITEMS = 50;

function scoreAfter(base: Score, balls: Ball[]): Score {
  const runs = base.runs + balls.reduce((sum, ball) => sum + ball.totalRuns, 0);
  const wickets = base.wickets + balls.reduce((sum, ball) => sum + Number(ball.wicket), 0);
  const legalBalls = base.legalBalls + balls.reduce((sum, ball) => sum + Number(ball.isLegal), 0);
  return {
    runs,
    wickets,
    legalBalls,
    overs: `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`,
    runRate: legalBalls ? Number(((runs * 6) / legalBalls).toFixed(2)) : 0,
  };
}

function mergeChatMessages(...groups: readonly ChatMessage[][]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const group of groups) for (const message of group) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).slice(-50);
}

function ballLabel(ball: Ball): string {
  if (ball.wicket) return 'WICKET';
  if (ball.extraType === 'WD') return `WIDE${ball.extras > 1 ? ` +${ball.extras - 1}` : ''}`;
  if (ball.extraType === 'NB') return `NO BALL · ${ball.totalRuns} run${ball.totalRuns === 1 ? '' : 's'}`;
  if (ball.batterRuns === 6) return 'SIX';
  if (ball.batterRuns === 4) return 'FOUR';
  if (ball.totalRuns === 0) return 'DOT BALL';
  return `${ball.totalRuns} RUN${ball.totalRuns === 1 ? '' : 'S'}`;
}

function ballTone(ball: Ball): string {
  if (ball.wicket) return 'tone-wicket';
  if (ball.batterRuns === 4 || ball.batterRuns === 6) return 'tone-boundary';
  if (!ball.isLegal) return 'tone-extra';
  return 'tone-run';
}

function formatTime(value?: string) {
  if (!value) return 'Just now';
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(value));
}

export default function App() {
  const [match, setMatch] = useState<Match | null>(null);
  const [score, setScore] = useState<Score | null>(null);
  const [balls, setBalls] = useState<Ball[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [auth, setAuth] = useState<{ token: string; user: FanUser } | null>(() => {
    try {
      const stored = sessionStorage.getItem('krikbuzz-fan-session');
      return stored ? JSON.parse(stored) as { token: string; user: FanUser } : null;
    } catch { return null; }
  });
  const lastSeq = useRef(0);
  const matchRef = useRef<Match | null>(null);
  const ballBuffer = useRef<Ball[]>([]);
  const socketRef = useRef<WebSocket | null>(null);

  const reloadMatch = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(`${API_BASE}/api/matches`, { signal });
    if (!response.ok) throw new Error(`Match request failed (${response.status})`);
    const payload = await response.json() as { matches?: Match[] };
    const current = payload.matches?.find((candidate) => candidate.id === 'demo') ?? payload.matches?.[0];
    if (!current) throw new Error('No live match is available');
    const cursor = Math.max(0, current.lastSeq - 24);
    const feedResponse = await fetch(`${API_BASE}/api/matches/${encodeURIComponent(current.id)}/balls?since=${cursor}`, { signal });
    if (!feedResponse.ok) throw new Error(`Ball feed request failed (${feedResponse.status})`);
    const feedPayload = await feedResponse.json() as { balls?: Ball[] };
    const replay = feedPayload.balls ?? [];
    const newer = replay.filter((ball) => ball.seq > current.lastSeq && ball.cycle === current.cycle && ball.innings === (current.innings ?? 1));
    const nextScore = scoreAfter(current.score, newer);
    const visible = replay
      .filter((ball) => ball.cycle === current.cycle && ball.innings === (current.innings ?? 1))
      .slice(-MAX_FEED_ITEMS)
      .reverse();
    const replayCursor = replay.reduce((highest, ball) => Math.max(highest, ball.seq), current.lastSeq);
    lastSeq.current = Math.max(lastSeq.current, replayCursor);
    matchRef.current = current;
    setMatch(current);
    setScore(nextScore);
    setBalls(visible);
    setError(null);
    return current;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void reloadMatch(controller.signal)
      .catch((reason: unknown) => {
        if (reason instanceof DOMException && reason.name === 'AbortError') return;
        setError(reason instanceof Error ? reason.message : 'Could not load the match');
      })
      .finally(() => setLoading(false));
    return () => controller.abort();
  }, [reloadMatch]);

  useEffect(() => {
    if (!match) return;
    let stopped = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let currentSocket: WebSocket | null = null;

    const connect = () => {
      if (stopped) return;
      setConnection((state) => state === 'connecting' ? 'connecting' : 'reconnecting');
      const pageProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsOrigin = API_BASE
        ? new URL(API_BASE, window.location.href).origin.replace(/^http/, 'ws')
        : `${pageProtocol}//${window.location.host}`;
      const url = `${wsOrigin}/ws?matchId=${encodeURIComponent(match.id)}&since=${lastSeq.current}`;
      const socket = new WebSocket(url);
      currentSocket = socket;
      socketRef.current = socket;

      socket.onopen = () => {
        setConnection('live');
        setError(null);
      };
      socket.onmessage = (event) => {
        let payload: Ball | ChatMessage | CommentaryMessage;
        try { payload = JSON.parse(String(event.data)) as Ball | ChatMessage | CommentaryMessage; } catch { return; }
        if (payload.type === 'commentary') {
          setBalls((previous) => previous.map((ball) => ball.seq === payload.seq ? { ...ball, commentary: payload.text } : ball));
          return;
        }
        if (payload.type === 'chat') {
          setChatMessages((previous) => previous.some((message) => message.id === payload.id)
            ? previous
            : [...previous, payload].slice(-50));
          return;
        }
        const ball = payload;
        if (ball.type !== 'ball' || !Number.isSafeInteger(ball.seq) || ball.seq <= lastSeq.current) return;
        if (ball.seq !== lastSeq.current + 1) {
          setConnection('reconnecting');
          socket.close();
          return;
        }
        lastSeq.current = ball.seq;
        const activeMatch = matchRef.current;
        if (activeMatch && (ball.cycle !== activeMatch.cycle || ball.innings !== (activeMatch.innings ?? 1))) {
          void reloadMatch().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Could not refresh match'));
          return;
        }
        if (activeMatch) {
          const overComplete = ball.isLegal && ball.legalBallNo === 6;
          const nextOver = overComplete ? (ball.over < 20 ? ball.over + 1 : null) : ball.over;
          const nextStatus = overComplete ? (nextOver === null ? null : 'scheduled') : 'locked';
          const nextMatch = { ...activeMatch, currentOver: nextOver, currentOverStatus: nextStatus };
          matchRef.current = nextMatch;
          setMatch(nextMatch);
        }
        setScore((previous) => previous ? scoreAfter(previous, [ball]) : previous);
        setBalls((previous) => [ball, ...previous].slice(0, MAX_FEED_ITEMS));
      };
      socket.onerror = () => {
        setConnection('offline');
        socket.close();
      };
      socket.onclose = () => {
        if (!stopped) {
          setConnection('reconnecting');
          retryTimer = setTimeout(connect, 1200);
        }
      };
    };

    connect();
    return () => {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      currentSocket?.close();
      if (socketRef.current === currentSocket) socketRef.current = null;
    };
  }, [match?.id, reloadMatch]);

  useEffect(() => {
    if (!match) return;
    let active = true;
    void fetch(`${API_BASE}/api/matches/${encodeURIComponent(match.id)}/chat?limit=50`)
      .then(async (response) => {
        if (!response.ok) throw new Error('Chat history unavailable');
        return await response.json() as { messages?: ChatMessage[] };
      })
      .then((result) => { if (active) setChatMessages((previous) => mergeChatMessages(result.messages ?? [], previous)); })
      .catch(() => { if (active) setChatMessages([]); });
    return () => { active = false; };
  }, [match?.id]);

  const currentOver = useMemo(() => {
    if (!balls.length) return [];
    const top = balls[0]!;
    return balls.filter((ball) => ball.cycle === top.cycle && ball.innings === top.innings && ball.over === top.over).slice(0, 12);
  }, [balls]);

  if (loading) {
    return <main className="page-shell"><div className="loading-card" aria-live="polite"><span className="loading-dot" /> Loading live match</div></main>;
  }
  if (error && !match) {
    return <main className="page-shell"><section className="error-card"><span className="eyebrow">MATCH CENTRE</span><h1>Can’t load the match right now.</h1><p>{error}</p><button className="button-primary" onClick={() => { setLoading(true); void reloadMatch().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Could not load the match')).finally(() => setLoading(false)); }}>Try again</button></section></main>;
  }
  if (!match || !score) return <main className="page-shell"><p role="status">No live match is available.</p></main>;

  const isLive = match.status === 'live';
  const battingTeam = match.battingTeam ?? match.teams.home;
  const bowlingTeam = battingTeam === match.teams.home ? match.teams.away : match.teams.home;
  const overDots = [...currentOver].reverse();

  return (
    <main className="page-shell">
      <header className="topbar">
        <a className="brand" href="#top" aria-label="Krikbuzz Live home"><span className="brand-mark">K</span><span>krikbuzz<span className="brand-live"> live</span></span></a>
        <div className="topbar-right">
          <span className={`connection-pill connection-${connection}`} role="status">
            <span className="connection-dot" aria-hidden="true" />
            {connection === 'live' ? 'CONNECTED' : connection === 'connecting' ? 'CONNECTING' : connection === 'offline' ? 'OFFLINE' : 'RECONNECTING'}
          </span>
          <button className="avatar-button" aria-label="Fan profile">F</button>
        </div>
      </header>

      <div className="content-wrap" id="top">
        <nav className="breadcrumb" aria-label="Breadcrumb"><span>CRICKET</span><span className="crumb-divider">/</span><span>INTERNATIONAL</span><span className="crumb-divider">/</span><span className="crumb-current">LIVE CENTRE</span></nav>

        <section className="match-hero" aria-labelledby="match-title">
          <div className="hero-topline">
            <div className="live-tag"><span className="live-pulse" /> {isLive ? 'LIVE MATCH' : match.status.toUpperCase()}</div>
            <div className="hero-meta">DEMO SERIES <span>·</span> CYCLE {match.cycle}</div>
          </div>
          <div className="match-heading-row">
            <div>
              <h1 id="match-title">{match.teams.home} <span>vs</span> {match.teams.away}</h1>
              <p className="match-subtitle">{battingTeam} batting <span>·</span> Innings {match.innings ?? 1}</p>
            </div>
            <div className="match-code"><span>MATCH ID</span><strong>{match.id.toUpperCase()}</strong></div>
          </div>

          <div className="scoreboard" aria-label="Live scoreboard" aria-live="polite" aria-atomic="true">
            <div className="team-score team-score-active">
              <div className="team-identity"><span className={`team-flag ${battingTeam === 'IND' ? 'flag-ind' : battingTeam === 'AUS' ? 'flag-aus' : ''}`}>{battingTeam.slice(0, 2)}</span><div><strong>{battingTeam}</strong><small>Batting</small></div></div>
              <div className="runs-display">{score.runs}<span>/{score.wickets}</span></div>
            </div>
            <div className="score-divider"><span>VS</span></div>
            <div className="team-score team-score-next">
              <div className="team-identity"><span className={`team-flag ${bowlingTeam === 'IND' ? 'flag-ind' : bowlingTeam === 'AUS' ? 'flag-aus' : ''}`}>{bowlingTeam.slice(0, 2)}</span><div><strong>{bowlingTeam}</strong><small>Bowling</small></div></div>
              <div className="runs-display runs-muted">—<span>/—</span></div>
            </div>
            <div className="score-details">
              <div><span>OVERS</span><strong>{score.overs}</strong></div>
              <div><span>RUN RATE</span><strong>{score.runRate.toFixed(2)}</strong></div>
              <div><span>LEGAL BALLS</span><strong>{score.legalBalls}</strong></div>
            </div>
          </div>

          <div className="hero-footer">
            <div className="batting-note"><span className="tiny-live-dot" /> <strong>{battingTeam}</strong> are at the crease <span className="footer-sep">·</span> {score.runs} runs from {score.legalBalls} legal balls</div>
            <div className="sequence-note">BALL #{lastSeq.current.toLocaleString()}</div>
          </div>
        </section>

        <div className="dashboard-grid">
          <section className="panel feed-panel" aria-labelledby="feed-heading">
            <div className="panel-heading">
              <div><span className="eyebrow">EVERY BALL, AS IT HAPPENS</span><h2 id="feed-heading">Ball by ball</h2></div>
              <span className="feed-live-label"><span className="live-pulse" /> LIVE FEED</span>
            </div>
            {connection !== 'live' && <div className="reconnect-banner" role="status">{connection === 'offline' ? 'Connection interrupted. Reconnecting to the match…' : 'Catching up with the latest deliveries…'}</div>}
            {error && <div className="inline-error" role="alert">Live score is connected, but refresh failed: {error}</div>}
            {balls.length === 0 ? (
              <div className="empty-feed"><span className="empty-ball">•</span><strong>Waiting for the first delivery</strong><p>The live feed will appear here as soon as the match starts.</p></div>
            ) : (
              <ol className="ball-list" aria-label="Recent deliveries, newest first">
                {balls.map((ball) => (
                  <li className="ball-item" key={`${ball.cycle}-${ball.innings}-${ball.seq}`}>
                    <span className={`ball-result ${ballTone(ball)}`}>{ball.wicket ? 'W' : ball.batterRuns === 6 ? '6' : ball.batterRuns === 4 ? '4' : ball.totalRuns}</span>
                    <div className="ball-copy"><div className="ball-copy-top"><strong>{ballLabel(ball)}</strong><span className="ball-meta">{ball.over}.{ball.legalBallNo ?? '•'} <span>·</span> #{ball.seq}</span></div><p>{ball.wicket ? `${ball.dismissedPlayer ?? ball.batter} out · ${ball.wicketKind ?? 'dismissed'}` : `${ball.bowler} to ${ball.batter}${ball.extraType ? ` · ${ball.extraType}` : ''}`}</p>{ball.commentary && <p className="ball-commentary">“{ball.commentary}”</p>}</div>
                    <time className="ball-time" dateTime={ball.eventTime}>{formatTime(ball.eventTime)}</time>
                  </li>
                ))}
              </ol>
            )}
          </section>

          <aside className="side-column">
            <section className="panel over-panel" aria-labelledby="over-heading">
              <div className="panel-heading compact-heading"><div><span className="eyebrow">CURRENT OVER</span><h2 id="over-heading">Over {currentOver[0]?.over ?? Math.floor(score.legalBalls / 6) + 1}</h2></div><span className="over-count">{currentOver.filter((ball) => ball.isLegal).length}<span> / 6</span></span></div>
              <div className="over-visual" aria-label="Current over deliveries">
                {overDots.length === 0 ? <span className="over-placeholder">Next ball loading</span> : overDots.map((ball) => <span key={ball.seq} className={`over-ball ${ballTone(ball)}`} title={`Ball ${ball.seq}: ${ballLabel(ball)}`}>{ball.wicket ? 'W' : ball.batterRuns === 6 ? '6' : ball.batterRuns === 4 ? '4' : ball.totalRuns}</span>)}
              </div>
              <div className="over-summary"><span>THIS OVER</span><strong>{currentOver.reduce((sum, ball) => sum + ball.totalRuns, 0)} runs</strong></div>
            </section>

            <PredictionPanel match={match} auth={auth} onAuth={setAuth} />
            <AskPanel matchId={match.id} />
            <ChatPanel matchId={match.id} auth={auth} messages={chatMessages} onMessages={setChatMessages} />

            <section className="insight-card" aria-labelledby="insight-heading">
              <div className="insight-icon" aria-hidden="true">✳</div>
              <span className="eyebrow">THE LIVE EDGE</span>
              <h2 id="insight-heading">Never lose a ball.</h2>
              <p>If your connection drops, we replay every delivery from your last-seen ball before returning you to live.</p>
              <div className="insight-footer"><span className="insight-line" /><span>SEQUENCE {lastSeq.current.toLocaleString()}</span></div>
            </section>

            <section className="panel match-info-panel" aria-label="Match details">
              <div className="info-row"><span>FORMAT</span><strong>T20 · 20 overs</strong></div>
              <div className="info-row"><span>INNINGS</span><strong>{match.innings ?? 1} of 1 · Cycle {match.cycle}</strong></div>
              <div className="info-row"><span>FEED STATUS</span><strong className="status-good"><span className="tiny-live-dot" /> {connection === 'live' ? 'Up to date' : 'Reconnecting'}</strong></div>
            </section>
          </aside>
        </div>

        <footer className="page-footer"><span>KRIKBUZZ LIVE</span><span>BUILT FOR EVERY BALL.</span><a href="#top">BACK TO TOP ↑</a></footer>
      </div>
    </main>
  );
}

function AskPanel({ matchId }: { matchId: string }) {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function ask(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!question.trim() || busy) return;
    setBusy(true); setError(''); setAnswer('');
    try {
      const response = await fetch(`${API_BASE}/api/matches/${encodeURIComponent(matchId)}/ask`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: question.trim() }),
      });
      const payload = await response.json() as { answer?: string; error?: string };
      if (!response.ok) throw new Error(payload.error ?? 'Could not answer that question');
      setAnswer(payload.answer ?? 'The stored match data cannot answer that question.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not reach the match assistant');
    } finally { setBusy(false); }
  }
  return <section className="panel ask-panel" aria-labelledby="ask-heading">
    <div className="panel-heading compact-heading"><div><span className="eyebrow">GROUNDED IN LIVE DATA</span><h2 id="ask-heading">Ask the match</h2></div><span aria-hidden="true">✳</span></div>
    <p className="chat-subtitle">Ask about this innings. Answers use the scorecard stored right now.</p>
    <form className="chat-form" onSubmit={(event) => void ask(event)}>
      <label className="sr-only" htmlFor="match-question">Question about the live match</label>
      <input id="match-question" value={question} onChange={(event) => setQuestion(event.target.value)} maxLength={500} placeholder="Who is the top scorer?" disabled={busy} />
      <button type="submit" disabled={busy || !question.trim()}>{busy ? 'Thinking…' : 'Ask'}</button>
    </form>
    <div className="ask-shortcuts" aria-label="Example questions">
      {['Current score?', 'What is the run rate?', 'Who is the top scorer?'].map((prompt) => <button type="button" key={prompt} onClick={() => setQuestion(prompt)}>{prompt}</button>)}
    </div>
    {answer && <p className="ask-answer" role="status">{answer}</p>}
    {error && <p className="chat-error" role="alert">{error}</p>}
  </section>;
}

const predictionOptions = [
  { value: '0-5', label: '0–5', note: 'Steady' },
  { value: '6-10', label: '6–10', note: 'Building' },
  { value: '11+', label: '11+', note: 'Big over' },
] as const;

interface LeaderboardEntry {
  rank: number;
  user: { id: string; name: string };
  points: number;
  settledPredictions: number;
  exactHits: number;
}
interface CurrentPrediction {
  id: string;
  bucket: string;
  points: number | null;
  submittedAt: string;
  settledAt: string | null;
}

function PredictionPanel({
  match,
  auth,
  onAuth,
}: {
  match: Match;
  auth: { token: string; user: FanUser } | null;
  onAuth: (value: { token: string; user: FanUser } | null) => void;
}) {
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [currentPrediction, setCurrentPrediction] = useState<CurrentPrediction | null>(null);
  const [formMode, setFormMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');

  const targetOver = match.currentOver === null
    ? null
    : match.currentOverStatus === 'locked'
      ? (match.currentOver < 20 ? match.currentOver + 1 : null)
      : match.currentOver;
  const targetKey = `${match.cycle}:${match.innings ?? 1}:${targetOver ?? 'none'}`;

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const response = await fetch(`${API_BASE}/api/matches/${encodeURIComponent(match.id)}/leaderboard`);
        if (!response.ok) throw new Error('Leaderboard unavailable');
        const result = await response.json() as { leaderboard?: LeaderboardEntry[] };
        if (active) setLeaderboard(result.leaderboard ?? []);
      } catch {
        if (active) setFailure('Leaderboard is temporarily unavailable.');
      }
    };
    void load();
    const timer = setInterval(() => { void load(); }, 5000);
    return () => { active = false; clearInterval(timer); };
  }, [match.id]);

  useEffect(() => {
    setSelected(null);
    setCurrentPrediction(null);
    setNotice('');
    setFailure('');
    if (!auth || targetOver === null) return;
    let active = true;
    const params = new URLSearchParams({ innings: String(match.innings ?? 1), over: String(targetOver) });
    void fetch(`${API_BASE}/api/matches/${encodeURIComponent(match.id)}/predictions?${params}`, {
      headers: { authorization: `Bearer ${auth.token}` },
    }).then(async (response) => {
      if (response.status === 401 || response.status === 403) throw new Error('Your session expired. Please sign in again.');
      if (response.status === 404) return null;
      if (!response.ok) throw new Error('Could not load your prediction.');
      return await response.json() as { prediction: CurrentPrediction | null };
    }).then((result) => {
      if (!active || !result?.prediction) return;
      setCurrentPrediction(result.prediction);
      setSelected(result.prediction.bucket);
    }).catch((reason: unknown) => {
      if (!active) return;
      const message = reason instanceof Error ? reason.message : 'Could not load your prediction.';
      if (message.includes('session expired')) {
        sessionStorage.removeItem('krikbuzz-fan-session');
        onAuth(null);
      }
      setFailure(message);
    });
    return () => { active = false; };
  }, [auth?.token, match.id, match.innings, targetKey, targetOver, onAuth]);

  async function submitAuth(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setNotice('');
    setFailure('');
    try {
      const response = await fetch(`${API_BASE}/api/auth/${formMode === 'signup' ? 'signup' : 'login'}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(formMode === 'signup' ? { email, password, name } : { email, password }),
      });
      const result = await response.json() as { token?: string; user?: FanUser; error?: string };
      if (!response.ok || !result.token || !result.user) throw new Error(result.error ?? 'Sign in failed.');
      const session = { token: result.token, user: result.user };
      sessionStorage.setItem('krikbuzz-fan-session', JSON.stringify(session));
      onAuth(session);
      setNotice(`Signed in as ${result.user.name}. Pick your runs bucket.`);
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : 'Sign in failed.');
    } finally {
      setBusy(false);
    }
  }

  async function submitPrediction() {
    if (!auth || !selected || targetOver === null) return;
    setBusy(true);
    setNotice('');
    setFailure('');
    try {
      const response = await fetch(`${API_BASE}/api/matches/${encodeURIComponent(match.id)}/predictions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}` },
        body: JSON.stringify({ innings: match.innings ?? 1, over: targetOver, bucket: selected }),
      });
      const result = await response.json() as { prediction?: CurrentPrediction; message?: string; error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Prediction could not be submitted.');
      setCurrentPrediction(result.prediction ? { ...result.prediction, points: null, settledAt: null } : null);
      setNotice(result.message ?? 'Prediction locked in.');
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : 'Prediction could not be submitted.');
    } finally {
      setBusy(false);
    }
  }

  function signOut() {
    sessionStorage.removeItem('krikbuzz-fan-session');
    onAuth(null);
    setSelected(null);
    setCurrentPrediction(null);
    setNotice('');
    setFailure('');
  }

  return (
    <section className="panel prediction-panel" aria-labelledby="prediction-heading">
      <div className="panel-heading compact-heading">
        <div><span className="eyebrow">PICK THE NEXT OVER</span><h2 id="prediction-heading">Fan predictions</h2></div>
        <span className="points-chip">10 PTS</span>
      </div>
      <p className="prediction-prompt">How many runs will {targetOver ? `over ${targetOver}` : 'the next over'} bring?</p>

      {!auth ? (
        <form className="fan-auth-form" onSubmit={(event) => void submitAuth(event)}>
          {formMode === 'signup' && <label className="field-label">Your name<input autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} required maxLength={80} /></label>}
          <label className="field-label">Email<input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} required /></label>
          <label className="field-label">Password<input type="password" autoComplete={formMode === 'signup' ? 'new-password' : 'current-password'} value={password} onChange={(event) => setPassword(event.target.value)} required minLength={8} /></label>
          <button className="button-primary prediction-submit" disabled={busy || targetOver === null}>{busy ? 'Please wait…' : formMode === 'signup' ? 'Create fan account' : 'Sign in to predict'}</button>
          <button type="button" className="text-button" onClick={() => { setFormMode((mode) => mode === 'login' ? 'signup' : 'login'); setFailure(''); }}>{formMode === 'login' ? 'New to Krikbuzz? Create an account' : 'Already a fan? Sign in'}</button>
        </form>
      ) : (
        <div className="prediction-content">
          <div className="fan-greeting"><span className="fan-avatar">{auth.user.name.slice(0, 1).toUpperCase()}</span><span>Playing as <strong>{auth.user.name}</strong></span><button className="signout-button" onClick={signOut}>Sign out</button></div>
          {targetOver === null ? (
            <p className="prediction-locked">The next prediction opens when the next cycle begins.</p>
          ) : currentPrediction ? (
            <div className="prediction-result" role="status">
              <span className="result-kicker">{currentPrediction.points === null ? 'PREDICTION LOCKED' : 'OVER SETTLED'}</span>
              <strong>{currentPrediction.bucket} runs</strong>
              {currentPrediction.points === null ? <span>We’ll score it when over {targetOver} is complete.</span> : <span className="points-earned">+{currentPrediction.points} points</span>}
            </div>
          ) : (
            <>
              <div className="bucket-options" role="group" aria-label="Runs prediction bucket">
                {predictionOptions.map((option) => <button key={option.value} className={`bucket-option ${selected === option.value ? 'bucket-selected' : ''}`} aria-pressed={selected === option.value} onClick={() => setSelected(option.value)}><strong>{option.label}</strong><span>{option.note}</span></button>)}
              </div>
              <button className="button-primary prediction-submit" disabled={!selected || busy} onClick={() => void submitPrediction()}>{busy ? 'Locking prediction…' : 'Lock my prediction'}</button>
              <p className="prediction-rules">10 points for an exact bucket · 3 for an adjacent bucket</p>
            </>
          )}
        </div>
      )}
      {notice && <p className="prediction-notice" role="status">{notice}</p>}
      {failure && <p className="prediction-failure" role="alert">{failure}</p>}

      <div className="leaderboard-block">
        <div className="leaderboard-heading"><span className="eyebrow">MATCH LEADERBOARD</span><span className="leaderboard-live"><span className="tiny-live-dot" /> UPDATING</span></div>
        {leaderboard.length === 0 ? <p className="leaderboard-empty">No scores yet. The leaderboard updates after the first over is settled.</p> : (
          <ol className="leaderboard-list">
            {leaderboard.slice(0, 5).map((entry) => <li key={entry.user.id}><span className={`rank-number ${entry.rank <= 3 ? 'rank-top' : ''}`}>{String(entry.rank).padStart(2, '0')}</span><span className="leaderboard-name">{entry.user.name}</span><span className="leaderboard-detail">{entry.exactHits} exact</span><strong className="leaderboard-points">{entry.points}<small> pts</small></strong></li>)}
          </ol>
        )}
      </div>
    </section>
  );
}

function ChatPanel({
  matchId,
  auth,
  messages,
  onMessages,
}: {
  matchId: string;
  auth: { token: string; user: FanUser } | null;
  messages: ChatMessage[];
  onMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
}) {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function sendMessage(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (!auth || !text || busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`${API_BASE}/api/matches/${encodeURIComponent(matchId)}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}` },
        body: JSON.stringify({ text }),
      });
      const result = await response.json() as { message?: ChatMessage; error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Message could not be sent.');
      if (result.message) onMessages((previous) => mergeChatMessages(previous, [result.message!]));
      setDraft('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Message could not be sent.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel chat-panel" aria-labelledby="chat-heading">
      <div className="panel-heading compact-heading">
        <div><span className="eyebrow">FANS AT THE GROUND</span><h2 id="chat-heading">Fan chat</h2></div>
        <span className="chat-online"><span className="tiny-live-dot" /> LIVE</span>
      </div>
      <p className="chat-subtitle">Keep it about the game. Five messages every 10 seconds.</p>
      {messages.length === 0 ? (
        <div className="chat-empty">No messages yet. Start the match conversation.</div>
      ) : (
        <ol className="chat-list" aria-label="Recent fan messages" aria-live="polite" aria-relevant="additions">
          {messages.slice(-30).map((message) => <li className={`chat-message ${auth?.user.id === message.user.id ? 'chat-message-mine' : ''}`} key={message.id}>
            <span className="chat-avatar" aria-hidden="true">{message.user.name.slice(0, 1).toUpperCase()}</span>
            <div className="chat-message-copy"><div><strong>{message.user.name}</strong><time dateTime={message.createdAt}>{formatTime(message.createdAt)}</time></div><p>{message.text}</p></div>
          </li>)}
        </ol>
      )}
      <form className="chat-form" onSubmit={(event) => void sendMessage(event)}>
        <label className="sr-only" htmlFor="fan-chat-input">Write a chat message</label>
        <input id="fan-chat-input" value={draft} onChange={(event) => setDraft(event.target.value)} maxLength={1000} placeholder={auth ? 'Say something about the match…' : 'Sign in above to join the chat'} disabled={!auth || busy} />
        <button type="submit" aria-label="Send message" disabled={!auth || busy || !draft.trim()}><span aria-hidden="true">↑</span></button>
      </form>
      <div className="chat-footnote"><span>{auth ? `${draft.length}/1000` : 'Fan account required'}</span><span>Messages are moderated</span></div>
      {error && <p className="chat-error" role="alert">{error}</p>}
    </section>
  );
}
