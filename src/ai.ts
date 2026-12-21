import type { Delivery } from './simulator.js';

export type QuestionIntent = 'score' | 'overs' | 'run_rate' | 'top_scorer' | 'last_wicket' | 'current_over' | 'unknown';

export interface CommentaryBall {
  matchId: string;
  cycle: number;
  innings: number;
  over: number;
  legalBallNo: number | null;
  batter: string;
  bowler: string;
  delivery: Delivery;
}

export function fallbackCommentary(ball: CommentaryBall): string {
  const { batter, bowler, delivery } = ball;
  if (delivery.wicket) return `Wicket! ${bowler} finds the breakthrough against ${batter}.`;
  if (delivery.extraType === 'WD') return `A wide from ${bowler} gives ${batter}'s side a free run.`;
  if (delivery.extraType === 'NB') return `No ball from ${bowler}; ${batter}'s side adds ${delivery.totalRuns}.`;
  if (delivery.batterRuns === 6) return `${batter} sends ${bowler}'s delivery over the rope for six.`;
  if (delivery.batterRuns === 4) return `${batter} finds the boundary off ${bowler}.`;
  if (delivery.totalRuns === 0) return `${bowler} keeps it tight; a dot ball to ${batter}.`;
  return `${batter} works ${bowler}'s delivery for ${delivery.totalRuns}.`;
}

export async function generateCommentary(ball: CommentaryBall): Promise<{ text: string; provider: string; model: string }> {
  const localText = fallbackCommentary(ball);
  const provider = process.env.LLM_PROVIDER?.toLowerCase();
  const data = {
    innings: ball.innings,
    over: ball.over,
    legalBall: ball.legalBallNo,
    batter: ball.batter,
    bowler: ball.bowler,
    batterRuns: ball.delivery.batterRuns,
    extras: ball.delivery.extras,
    extraType: ball.delivery.extraType,
    totalRuns: ball.delivery.totalRuns,
    wicket: ball.delivery.wicket,
    wicketKind: ball.delivery.wicketKind,
  };
  if (provider === 'groq' && process.env.GROQ_API_KEY) {
    const model = process.env.GROQ_MODEL ?? 'llama-3.1-8b-instant';
    const text = await groqText(
      model,
      'Write one lively cricket commentary sentence of at most 18 words from the supplied delivery JSON only. Do not add score, match context, or player facts that are absent. Return only the sentence.',
      JSON.stringify(data),
    );
    if (text) return { text: oneLine(text, localText), provider: 'groq', model };
  }
  if (provider === 'gemini' && process.env.GEMINI_API_KEY) {
    const model = process.env.GEMINI_MODEL ?? 'gemini-2.0-flash';
    const text = await geminiText(
      model,
      'Write one lively cricket commentary sentence of at most 18 words from the supplied delivery JSON only. Do not add score, match context, or player facts that are absent. Return only the sentence.',
      JSON.stringify(data),
    );
    if (text) return { text: oneLine(text, localText), provider: 'gemini', model };
  }
  return { text: localText, provider: 'local-fallback', model: 'deterministic-v1' };
}

export async function classifyQuestion(question: string): Promise<QuestionIntent> {
  const fallback = detectQuestionIntent(question);
  const provider = process.env.LLM_PROVIDER?.toLowerCase();
  const instruction = `Classify the user's cricket question about the current live match. Return exactly one label from: score, overs, run_rate, top_scorer, last_wicket, current_over, unknown. Use unknown for historical, career, future, player availability, or unsupported questions. Question: ${question}`;
  let answer: string | null = null;
  if (provider === 'groq' && process.env.GROQ_API_KEY) {
    answer = await groqText(process.env.GROQ_MODEL ?? 'llama-3.1-8b-instant', 'Return one supported intent label only.', instruction);
  } else if (provider === 'gemini' && process.env.GEMINI_API_KEY) {
    answer = await geminiText(process.env.GEMINI_MODEL ?? 'gemini-2.0-flash', 'Return one supported intent label only.', instruction);
  }
  const allowed: QuestionIntent[] = ['score', 'overs', 'run_rate', 'top_scorer', 'last_wicket', 'current_over', 'unknown'];
  const intent = answer?.trim().toLowerCase() as QuestionIntent | undefined;
  // The model can select only an allowlisted data query; answers and figures are produced by SQL/application code.
  return intent && allowed.includes(intent) ? intent : fallback;
}

export function detectQuestionIntent(question: string): QuestionIntent {
  const q = question.toLowerCase();
  if (/\b(?:career|all[- ]time|last season|historical|in 20\d\d|next match|future|injur|available)\b/.test(q)) return 'unknown';
  if (/\b(?:top scorer|top run scorer|highest scorer|most runs|leading run scorer|leading in runs)\b/.test(q)) return 'top_scorer';
  if (/\b(?:last wicket|last out|who got out|who was dismissed|last dismissal)\b/.test(q)) return 'last_wicket';
  if (/\b(?:this over|current over|runs in the over|over total)\b/.test(q)) return 'current_over';
  if (/\b(?:run rate|runs per over)\b/.test(q)) return 'run_rate';
  if (/\b(?:overs bowled|overs played|legal balls|how many overs)\b/.test(q)) return 'overs';
  if (/\b(?:score|how many runs|how many wickets|current total|runs and wickets)\b/.test(q)) return 'score';
  return 'unknown';
}

async function groqText(model: string, system: string, user: string): Promise<string | null> {
  try {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, temperature: 0.2, max_tokens: 64, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) return null;
    const payload = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
    return payload.choices?.[0]?.message?.content?.trim() || null;
  } catch { return null; }
}

async function geminiText(model: string, system: string, user: string): Promise<string | null> {
  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY!, 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 64 },
      }),
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) return null;
    const payload = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    return payload.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join(' ').trim() || null;
  } catch { return null; }
}

function oneLine(value: string, fallback: string): string {
  const text = value.replace(/[\r\n]+/g, ' ').replace(/^['"`]+|['"`]+$/g, '').trim();
  if (!text || text.length > 180) return fallback;
  return text;
}
