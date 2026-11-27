import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import {
  checkRateLimit, checkSessionLimit, createSession, getSession, removeSession,
  SESSION_COOKIE, SESSION_TTL_MS, signSessionCookie, touch, verifySessionCookie,
  type AppMode, type ConversationTopic, type Country, type Mood, type NegotiationStyle, type Turn,
} from '@/lib/session-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const countries: Record<Country, { name: string; language: string }> = {
  belarus: { name: 'Беларусь', language: 'только русский; иногда можно естественно вставить отдельное белорусское слово, но весь ответ остаётся русским' },
  usa: { name: 'США', language: 'только английский; не переключайся на русский' },
  finland: { name: 'Финляндия', language: 'только финский; не переключайся на русский или английский' },
  uk: { name: 'Великобритания', language: 'только английский; не переключайся на русский' },
};
const coachTopics: Record<ConversationTopic, string> = {
  nature: 'природа и окружающая среда', culture: 'культура, традиции и искусство', geography: 'география и особенности стран',
};
const styles: Record<NegotiationStyle, string> = {
  friendly: 'дружелюбный, внимательный, ищет точки соприкосновения и охотно исследует компромиссы',
  constructive: 'конструктивный и деловой, аргументирует интересы стороны и предлагает реалистичные компромиссы',
  firm: 'принципиальный и сдержанный, твёрдо отстаивает ключевые интересы и соглашается на компромисс только при ясной взаимной выгоде',
};
const moods: Mood[] = ['neutral', 'friendly', 'thinking', 'curious', 'concerned', 'happy'];
const maxBodyBytes = 12_000;

// GigaChat personal access has one generation stream. A process-local FIFO makes
// the shared-hosting demo predictable for a small classroom group.
const MAX_GIGACHAT_IN_FLIGHT = 6;
let gigachatInFlight = 0;
let gigachatQueue: Array<() => void> = [];
let gigachatAccessToken = '';
let gigachatTokenExpiresAt = 0;
type GigaJob = { sessionId: string; ipKey: string; status: 'pending' | 'done' | 'error'; result?: Record<string, unknown>; error?: string; expiresAt: number };
const gigachatJobs = new Map<string, GigaJob>();

type Provider = 'gigachat' | 'groq' | 'xai' | 'demo';
function configuredProvider(): Provider {
  const selected = process.env.AI_PROVIDER?.toLowerCase();
  if (selected === 'gigachat' && process.env.GIGACHAT_AUTH_KEY) return 'gigachat';
  if (selected === 'groq' && process.env.GROQ_API_KEY) return 'groq';
  if (selected === 'xai' && process.env.XAI_API_KEY) return 'xai';
  if (selected === 'demo') return 'demo';
  if (!selected || selected === 'auto') {
    if (process.env.GIGACHAT_AUTH_KEY) return 'gigachat';
    if (process.env.GROQ_API_KEY) return 'groq';
    if (process.env.XAI_API_KEY) return 'xai';
  }
  return 'demo';
}

async function withGigaChatSlot<T>(work: () => Promise<T>): Promise<T> {
  if (gigachatInFlight >= MAX_GIGACHAT_IN_FLIGHT) {
    throw new Error('Сейчас все места заняты. Подождите немного и отправьте сообщение ещё раз.');
  }
  gigachatInFlight += 1;
  if (gigachatInFlight > 1) await new Promise<void>((resolve) => gigachatQueue.push(resolve));
  try { return await work(); }
  finally {
    gigachatInFlight -= 1;
    const next = gigachatQueue.shift();
    if (next) next();
  }
}

async function getGigaChatToken() {
  if (gigachatAccessToken && Date.now() < gigachatTokenExpiresAt - 60_000) return gigachatAccessToken;
  const key = process.env.GIGACHAT_AUTH_KEY;
  if (!key) throw new Error('Добавьте ключ GigaChat в настройки сервера.');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch('https://ngw.devices.sberbank.ru:9443/api/v2/oauth', {
      method: 'POST', signal: controller.signal,
      headers: {
        Authorization: `Basic ${key}`, 'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json', 'RqUID': randomUUID(),
      },
      body: 'scope=GIGACHAT_API_PERS',
    });
    if (!response.ok) {
      console.error('GigaChat OAuth returned status', response.status);
      throw new Error(response.status === 401 || response.status === 403
        ? 'GigaChat не принял ключ авторизации. Проверьте ключ и его тип.'
        : 'GigaChat временно не выдал токен. Попробуйте ещё раз.');
    }
    const payload = await response.json() as { access_token?: unknown; expires_at?: unknown };
    if (typeof payload.access_token !== 'string' || !payload.access_token) throw new Error('GigaChat вернул неверный токен.');
    gigachatAccessToken = payload.access_token;
    // GigaChat returns expires_at as Unix seconds; tolerate milliseconds too.
    const expiryValue = typeof payload.expires_at === 'number' ? payload.expires_at : 0;
    const expiry = expiryValue ? (expiryValue < 1_000_000_000_000 ? expiryValue * 1000 : expiryValue) : Date.now() + 30 * 60_000;
    gigachatTokenExpiresAt = expiry > Date.now() + 60_000 ? expiry : Date.now() + 30 * 60_000;
    return gigachatAccessToken;
  } catch (error) {
    if (error instanceof Error && (error.message.startsWith('GigaChat') || error.message.startsWith('Добавьте'))) throw error;
    console.error('GigaChat OAuth request failed');
    throw new Error('Не удалось подключиться к GigaChat. Проверьте доступ сервера к API и сертификаты.');
  } finally { clearTimeout(timeout); }
}

function clientIpKey(request: NextRequest) {
  // Vercel supplies x-real-ip; the first forwarded address is only a portable fallback.
  const ip = request.headers.get('x-real-ip') || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  return ip.slice(0, 64);
}
function jsonError(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}
function requestUsesHttps(request: NextRequest) {
  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0].trim().toLowerCase();
  return forwardedProto ? forwardedProto === 'https' : request.nextUrl.protocol === 'https:';
}
function setSessionCookie(response: NextResponse, id: string, ipKey: string, secure: boolean) {
  response.cookies.set(SESSION_COOKIE, signSessionCookie(id, ipKey), {
    httpOnly: true, secure, sameSite: 'lax',
    path: '/', maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}
function validHistory(value: unknown): value is Turn[] {
  return Array.isArray(value) && value.length <= 24 && value.every((turn) =>
    !!turn && typeof turn === 'object' && ['user', 'assistant'].includes((turn as Turn).role) &&
    typeof (turn as Turn).content === 'string' && (turn as Turn).content.length <= 1000);
}
function outputSchema() {
  return {
    type: 'object', additionalProperties: false,
    required: ['reply', 'progress', 'rationale', 'mood', 'userVersion', 'explanation'],
    properties: {
      reply: { type: 'string' }, progress: { type: 'integer', minimum: 0, maximum: 100 },
      rationale: { type: 'string' }, mood: { type: 'string', enum: moods },
      userVersion: { type: 'string' }, explanation: { type: 'string' },
    },
  };
}
function demoReply(session: ReturnType<typeof createSession>, message: string) {
  const lower = message.toLocaleLowerCase('ru');
  const collaborative = /соглас|компромисс|предлага|совмест|взаим|готов|давайте|решени/.test(lower);
  const progress = Math.min(100, session.progress + (collaborative ? 14 : session.progress === 0 ? 5 : 8));
  const isQuestion = /\?/.test(message);
  const reply = session.turns.filter(turn => turn.role === 'user').length === 1
    ? `Спасибо, я понял вашу тему: «${message.slice(0, 180)}». Со стороны ${countries[session.country].name} для нас важны конкретные условия и взаимная выгода. Какой результат вы хотели бы получить в первую очередь?`
    : collaborative
      ? 'В вашем предложении есть основа для договорённости. Давайте уточним взаимные обязательства: на какой конкретный шаг готова ваша сторона и что вы хотели бы получить в ответ?'
      : isQuestion
        ? 'Это важный вопрос. Наша позиция зависит от того, насколько предложение учитывает интересы обеих сторон. Как вы предлагаете распределить ответственность и пользу?'
        : 'Понимаю вашу позицию. Со стороны собеседника остаются вопросы о практической реализации и взаимной выгоде. Какое условие помогло бы обеим сторонам принять это решение?';
  const mood: Mood = collaborative ? 'friendly' : isQuestion ? 'curious' : session.turns.length > 2 ? 'concerned' : 'neutral';
  const localizedReply = session.country === 'usa'
    ? 'Thank you for sharing your position. What practical step could help both sides move forward?'
    : session.country === 'finland'
      ? 'Kiitos näkökulmastasi. Mikä käytännön askel auttaisi molempia osapuolia etenemään?'
      : reply;
  const rationale = session.country === 'usa'
    ? 'We are clarifying each side’s interests and looking for practical common ground.'
    : session.country === 'finland'
      ? 'Selvitämme osapuolten etuja ja etsimme käytännöllistä yhteistä ratkaisua.'
      : collaborative ? 'Появились общие предложения; следующий шаг — уточнить взаимные обязательства.' : 'Уточняем интересы сторон и ищем точки для предметного компромисса.';
  return { reply: localizedReply, progress, rationale, mood, userVersion: '', explanation: '' };
}
function clampResult(value: unknown, previousProgress: number, country: Country) {
  if (!value || typeof value !== 'object') throw new Error('Неверный формат ответа модели.');
  const result = value as Record<string, unknown>;
  if (typeof result.reply !== 'string' || !result.reply.trim() || result.reply.length > 4000) {
    throw new Error('Неверный формат ответа модели.');
  }
  // Some GigaChat turns omit a secondary field despite returning valid JSON.
  // Keep the conversation usable and safely default optional presentation fields.
  const fallbackRationale: Record<Country, string> = {
    belarus: 'Уточняем позиции и ищем следующий шаг к договорённости.',
    usa: 'We are clarifying positions and looking for the next step toward agreement.',
    finland: 'Selvennämme osapuolten näkemyksiä ja etsimme seuraavaa askelta kohti sopimusta.',
    uk: 'We are clarifying positions and looking for the next step toward agreement.',
  };
  const progress = typeof result.progress === 'number' && Number.isFinite(result.progress)
    ? result.progress : previousProgress;
  const rationale = typeof result.rationale === 'string' && result.rationale.trim().length <= 400
    ? result.rationale.trim() : fallbackRationale[country];
  const mood = typeof result.mood === 'string' && moods.includes(result.mood as Mood)
    ? result.mood as Mood : 'neutral';
  const userVersion = typeof result.userVersion === 'string' && result.userVersion.length <= 1500
    ? result.userVersion.trim() : '';
  const explanation = typeof result.explanation === 'string' && result.explanation.length <= 1000
    ? result.explanation.trim() : '';
  return {
    reply: result.reply.trim(), progress: Math.min(100, Math.max(previousProgress, Math.round(progress))),
    rationale, mood, userVersion, explanation,
  };
}

async function modelReply(turns: Turn[], country: Country, style: NegotiationStyle, progress: number, mode: AppMode, topic: ConversationTopic) {
  const provider = configuredProvider();
  if (provider === 'demo') return null;
  const isGroq = provider === 'groq';
  const isGigaChat = provider === 'gigachat';
  const apiKey = isGigaChat ? '' : provider === 'groq' ? process.env.GROQ_API_KEY : process.env.XAI_API_KEY;
  const baseUrl = (isGigaChat ? 'https://api.giga.chat/v1' : process.env.AI_BASE_URL || (isGroq ? 'https://api.groq.com/openai/v1' : process.env.XAI_BASE_URL || 'https://api.x.ai/v1')).replace(/\/$/, '');
  const model = isGigaChat ? process.env.GIGACHAT_MODEL || 'GigaChat-2' : process.env.AI_MODEL || (isGroq ? 'openai/gpt-oss-20b' : process.env.XAI_MODEL || 'grok-3-mini');
  const system = mode === 'coach'
    ? `Ты — Алекс, доброжелательный преподаватель языка. Страна/язык обучения: ${countries[country].name}, ${countries[country].language}. Тема урока: ${coachTopics[topic]}. Тренерские ответы, объяснение и перевод должны быть только на изучаемом языке; исключение — если нужно понять русское сообщение, поле userVersion содержит только его перевод на изучаемый язык, а explanation оставь пустым. Сначала определи язык сообщения ученика. Если оно написано по-русски, переведи его на изучаемый язык в userVersion, не меняя смысл. Если оно написано на изучаемом языке, исправь орфографию, лексику и грамматику, сохрани смысл и стиль ученика; верни улучшенный вариант в userVersion, а в explanation коротко и мягко объясни исправления на изучаемом языке. Если ошибок нет, повтори исходную фразу и похвали кратко на изучаемом языке. Затем ответь на смысл сообщения в reply и задай простой вопрос, чтобы продолжить беседу. Держись темы «${coachTopics[topic]}». Если ученик уходит от неё, мягко напомни тему на изучаемом языке и задай связанный вопрос. Не используй русский нигде в reply, explanation или rationale. Не проси персональные данные. Возвращай только один JSON по схеме; progress оставь 0, mood подбери по ситуации.`
    : `Ты — Алекс, учебный симулятор дипломатического собеседника, представляющий ${countries[country].name}. Веди реалистичные, уважительные учебные переговоры. Стиль: ${styles[style]}. И reply, и rationale пиши только на языке: ${countries[country].language}. Контекст страны — ориентир для моделирования позиции государства, а не утверждение о характере его жителей. Не выдавай себя за реального чиновника и не представляй вымышленные факты как актуальную официальную позицию. При сомнении уточняй условия. Не проси личные данные, имена или контакты; если пользователь делится ими, не повторяй. Оценивай сближение позиций от 0 до 100 по достижению исходной цели и конкретности взаимных договорённостей; прогресс обычно должен быть монотонным. Текущий прогресс: ${progress}%. userVersion и explanation должны быть пустыми строками. Ответь строго одним JSON-объектом по заданной схеме. mood — соответствующая эмоция.`;
  const execute = async () => {
   const controller = new AbortController();
   // Keep upstream waits short: shared hosting has tight process and request limits.
   const timeout = setTimeout(() => controller.abort(), 18_000);
   try {
    const token = isGigaChat ? await getGigaChatToken() : apiKey;
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST', signal: controller.signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model, temperature: 0.7, max_tokens: 450,
        ...(isGroq && model.startsWith('openai/gpt-oss-') ? { reasoning_effort: 'low' } : {}),
        messages: [{ role: 'system', content: system }, ...turns.slice(-10).map(turn => ({ role: turn.role, content: turn.content }))],
        response_format: isGigaChat
          ? { type: 'json_schema', schema: outputSchema(), strict: true }
          : { type: 'json_schema', json_schema: { name: 'conversation_turn', strict: true, schema: outputSchema() } },
      }),
    });
    if (!response.ok) {
      const status = response.status;
      console.error(`${provider} API returned status`, status);
      throw new Error(status === 429 ? 'Сервис занят. Подождите немного и попробуйте ещё раз.' : isGigaChat && (status === 401 || status === 403) ? 'GigaChat отклонил токен. Проверьте ключ авторизации.' : 'ИИ сейчас недоступен. Попробуйте ещё раз через минуту.');
    }
    const payload: unknown = await response.json();
    const content = (payload as { choices?: { message?: { content?: unknown } }[] })?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('ИИ вернул неожиданный ответ. Попробуйте ещё раз.');
    let parsed: unknown;
    try { parsed = JSON.parse(content); } catch { throw new Error('ИИ вернул неожиданный ответ. Попробуйте ещё раз.'); }
    const result = clampResult(parsed, progress, country);
    if (mode === 'coach' && !result.userVersion) throw new Error('ИИ не подготовил исправление или перевод. Попробуйте ещё раз.');
    return result;
  } catch (error) {
    if (error instanceof Error && (error.name === 'AbortError' || error.message.startsWith('Сервис') || error.message.startsWith('ИИ') || error.message.startsWith('Языковой тренер') || error.message.startsWith('GigaChat') || error.message.startsWith('Добавьте ключ GigaChat'))) {
      if (error.name === 'AbortError') throw new Error('Ответ занимает слишком много времени. Попробуйте ещё раз.');
      throw error;
    }
    if (error instanceof Error && error.message.startsWith('Не удалось подключиться к GigaChat')) throw error;
    if (error instanceof Error && error.message === 'Неверный формат ответа модели.') {
      console.error(`${provider} returned an invalid structured response`);
      throw new Error('ИИ ответил в неожиданном формате. Повторите сообщение.');
    }
    const causeCode = error instanceof Error
      ? (error as Error & { cause?: { code?: unknown } }).cause?.code
      : undefined;
    console.error(`${provider} API request failed`, error instanceof Error ? error.name : 'UnknownError', causeCode || 'no-cause-code');
    if (causeCode === 'SELF_SIGNED_CERT_IN_CHAIN' || causeCode === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
      throw new Error('Node.js не доверяет сертификату GigaChat. Проверьте NODE_EXTRA_CA_CERTS в настройке Passenger.');
    }
    throw new Error('Не удалось связаться с ИИ. Попробуйте ещё раз через минуту.');
   } finally { clearTimeout(timeout); }
  };
  return isGigaChat ? withGigaChatSlot(execute) : execute();
}

function finishTurn(session: ReturnType<typeof createSession>, message: string, result: Awaited<ReturnType<typeof modelReply>>) {
  if (!result) throw new Error('Модель не настроена.');
  const addedTurns: Turn[] = [{ role: 'user', content: message }];
  if (session.mode === 'coach' && result.userVersion) {
    addedTurns.push({ role: 'assistant', content: [result.userVersion, result.explanation].filter(Boolean).join('\n') });
  }
  addedTurns.push({ role: 'assistant', content: result.reply });
  session.turns.push(...addedTurns);
  session.progress = result.progress;
  session.rationale = result.rationale;
  touch(session);
  return { ...result, demo: configuredProvider() === 'demo' };
}

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of gigachatJobs) if (job.expiresAt < now) gigachatJobs.delete(id);
}, 60_000).unref();

export async function POST(request: NextRequest) {
  const ipKey = clientIpKey(request);
  if (!checkRateLimit(ipKey)) return jsonError(429, 'Слишком много сообщений. Подождите минуту и попробуйте снова.');
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > maxBodyBytes) return jsonError(413, 'Сообщение слишком большое.');
  let body: unknown;
  try {
    const raw = await request.text();
    if (Buffer.byteLength(raw, 'utf8') > maxBodyBytes) return jsonError(413, 'Сообщение слишком большое.');
    body = JSON.parse(raw);
  } catch { return jsonError(400, 'Отправьте сообщение в формате JSON.'); }
  if (!body || typeof body !== 'object') return jsonError(400, 'Проверьте данные сообщения.');
  const data = body as Record<string, unknown>;
  if (data.mode !== 'diplomat' && data.mode !== 'coach') return jsonError(400, 'Выберите режим приложения.');
  const mode: AppMode = data.mode === 'coach' ? 'coach' : 'diplomat';
  if (mode === 'coach' && data.topic !== 'nature' && data.topic !== 'culture' && data.topic !== 'geography') return jsonError(400, 'Выберите тему разговора.');
  const topic = (data.topic === 'culture' || data.topic === 'geography' ? data.topic : 'nature') as ConversationTopic;
  if (typeof data.message !== 'string' || data.message.trim().length === 0 || data.message.length > 1000)
    return jsonError(400, 'Сообщение должно содержать от 1 до 1000 символов.');
  const validCountry = mode === 'coach'
    ? data.country === 'finland' || data.country === 'uk'
    : data.country === 'belarus' || data.country === 'usa' || data.country === 'finland';
  if (!validCountry) return jsonError(400, 'Выберите страну для выбранного режима.');
  const country = data.country as Country;
  if (data.style !== 'friendly' && data.style !== 'constructive' && data.style !== 'firm') return jsonError(400, 'Выберите стиль переговоров.');
  if (!validHistory(data.history)) return jsonError(400, 'Контекст беседы слишком большой или имеет неверный формат.');

  const sessionId = verifySessionCookie(request.cookies.get(SESSION_COOKIE)?.value, ipKey);
  let session = sessionId ? getSession(sessionId, ipKey) : null;
  const isNew = !session;
  if (isNew && data.history.length > 0) return jsonError(410, 'Встреча завершилась после 10 минут бездействия. Начните новые переговоры.');
  if (!session) session = createSession(ipKey, country, data.style, mode, topic);
  if (!isNew && session.turns.length === 0) { session.country = country; session.style = data.style; session.mode = mode; session.topic = topic; }
  else if (!isNew && (session.country !== country || session.style !== data.style || session.mode !== mode || session.topic !== topic)) return jsonError(409, 'Начните новый диалог, чтобы изменить параметры.');
  // The server copy is authoritative; client-provided history is used only to detect a stale tab.
  if (data.history.length !== session.turns.length) return jsonError(409, 'Контекст беседы обновился. Обновите страницу и продолжите.');
  if (!checkSessionLimit(session)) return jsonError(429, 'Для этой встречи достигнут лимит сообщений. Начните новые переговоры.');
  const userMessage = data.message.trim();
  const turns = [...session.turns, { role: 'user' as const, content: userMessage }];
  try {
    if (session.mode === 'coach' && configuredProvider() === 'demo') {
      throw new Error('Языковой тренер требует подключённого ИИ. Добавьте ключ GigaChat в настройки сервера.');
    }
    if (configuredProvider() === 'gigachat') {
      if (gigachatInFlight >= MAX_GIGACHAT_IN_FLIGHT) return jsonError(429, 'Сейчас все места заняты. Подождите немного и отправьте сообщение ещё раз.');
      const jobId = randomUUID();
      const job: GigaJob = { sessionId: session.id, ipKey, status: 'pending', expiresAt: Date.now() + 5 * 60_000 };
      gigachatJobs.set(jobId, job);
      // Start or enqueue in the background; the browser polls this short endpoint
      // so Passenger does not need to keep one HTTP request open for the whole queue.
      void modelReply(turns, session.country, session.style, session.progress, session.mode, session.topic)
        .then((modelResult) => {
          const result = finishTurn(session!, userMessage, modelResult);
          job.result = result;
          job.status = 'done';
          job.expiresAt = Date.now() + 5 * 60_000;
        })
        .catch((error: unknown) => {
          touch(session!);
          job.error = error instanceof Error ? error.message : 'Сервис временно недоступен.';
          job.status = 'error';
          job.expiresAt = Date.now() + 5 * 60_000;
        });
      const response = NextResponse.json({ jobId, status: 'pending' }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
      setSessionCookie(response, session.id, ipKey, requestUsesHttps(request));
      return response;
    }
    const result = (await modelReply(turns, session.country, session.style, session.progress, session.mode, session.topic)) ?? { ...demoReply(session, userMessage), demo: true };
    const response = NextResponse.json(finishTurn(session, userMessage, result), { headers: { 'Cache-Control': 'no-store' } });
    setSessionCookie(response, session.id, ipKey, requestUsesHttps(request));
    return response;
  } catch (error) {
    // Keep the session alive so a transient provider error can be retried.
    touch(session);
    const message = error instanceof Error ? error.message : 'Сервис временно недоступен.';
    const response = jsonError(message.startsWith('Сейчас все места заняты') ? 429 : 502, message);
    setSessionCookie(response, session.id, ipKey, requestUsesHttps(request));
    return response;
  }
}

export async function GET(request: NextRequest) {
  const ipKey = clientIpKey(request);
  const sessionId = verifySessionCookie(request.cookies.get(SESSION_COOKIE)?.value, ipKey);
  const jobId = request.nextUrl.searchParams.get('jobId');
  const job = jobId ? gigachatJobs.get(jobId) : null;
  if (!job || !sessionId || job.sessionId !== sessionId || job.ipKey !== ipKey) return jsonError(404, 'Запрос не найден или срок ожидания истёк.');
  if (job.status === 'pending') return NextResponse.json({ status: 'pending' }, { headers: { 'Cache-Control': 'no-store' } });
  if (job.status === 'error') return NextResponse.json({ status: 'error', error: job.error }, { headers: { 'Cache-Control': 'no-store' } });
  return NextResponse.json({ status: 'done', result: job.result }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function DELETE(request: NextRequest) {
  const ipKey = clientIpKey(request);
  const id = verifySessionCookie(request.cookies.get(SESSION_COOKIE)?.value, ipKey);
  if (id) removeSession(id);
  const response = NextResponse.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
  response.cookies.set(SESSION_COOKIE, '', { httpOnly: true, secure: requestUsesHttps(request), sameSite: 'lax', path: '/', maxAge: 0 });
  return response;
}
