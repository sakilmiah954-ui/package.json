const express = require('express');
const Alexa = require('ask-sdk-core');
const { ExpressAdapter } = require('ask-sdk-express-adapter');

const ASSISTANT_NAME = process.env.ASSISTANT_NAME || 'Jarvis';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const TIMEOUT_MS = 6500;

const EXIT_PHRASES = new Set([
  'stop', 'exit', 'quit', 'bye', 'goodbye', 'cancel', 'close',
  'band karo', 'bas karo', 'ruk jao', 'nothing else', 'that is all', 'thats all',
]);

function sanitizeForSpeech(text, maxLength = 750) {
  if (typeof text !== 'string') return '';
  const cleaned = text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/^\s*[-+•]\s+/gm, '')
    .replace(/&/g, ' and ')
    .replace(/[<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length <= maxLength) return cleaned;
  const slice = cleaned.slice(0, maxLength);
  const lastPeriod = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('? '), slice.lastIndexOf('! '));
  return lastPeriod > maxLength * 0.5 ? slice.slice(0, lastPeriod + 1).trim() : `${slice.trim()}...`;
}

function isExitCommand(text) {
  if (typeof text !== 'string') return false;
  const normalized = text.toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
  return EXIT_PHRASES.has(normalized);
}

async function askGemini(prompt, history = []) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is missing.');

  const systemPrompt =
    process.env.SYSTEM_PROMPT ||
    `You are ${ASSISTANT_NAME}, a smart, friendly voice AI assistant on an Amazon Echo speaker. Reply naturally in 2 to 4 short sentences. Match the user's language (Hinglish, Hindi, or English). Never use markdown, asterisks, bullet lists, or emojis.`;

  const contents = [
    ...history.map((t) => ({ role: t.role === 'assistant' ? 'model' : 'user', parts: [{ text: t.content }] })),
    { role: 'user', parts: [{ text: prompt }] },
  ];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          generationConfig: { temperature: 0.7, maxOutputTokens: 350 },
        }),
        signal: controller.signal,
      }
    );
    if (!res.ok) throw new Error(`Gemini API error (${res.status})`);
    const data = await res.json();
    const reply = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join(' ').trim();
    if (!reply) throw new Error('Empty Gemini reply');
    return reply;
  } finally {
    clearTimeout(timer);
  }
}

function elicitNextQuestion(responseBuilder, speechText, repromptText) {
  return responseBuilder
    .speak(speechText)
    .reprompt(repromptText)
    .addElicitSlotDirective('query', {
      name: 'AskJarvisIntent',
      confirmationStatus: 'NONE',
      slots: { query: { name: 'query', confirmationStatus: 'NONE' } },
    })
    .getResponse();
}

const LaunchRequestHandler = {
  canHandle: (h) => Alexa.getRequestType(h.requestEnvelope) === 'LaunchRequest',
  handle(h) {
    const attrs = h.attributesManager.getSessionAttributes();
    attrs.history = [];
    h.attributesManager.setSessionAttributes(attrs);

    if (!process.env.GEMINI_API_KEY) {
      return h.responseBuilder
        .speak(`${ASSISTANT_NAME} abhi configure nahi hai. Kripya Railway mein GEMINI_API_KEY set karein.`)
        .withShouldEndSession(true)
        .getResponse();
    }
    return elicitNextQuestion(
      h.responseBuilder,
      `Haan boliye, main ${ASSISTANT_NAME} hoon. Aap kya poochna chahte hain?`,
      'Boliye, main sun raha hoon.'
    );
  },
};

const AskJarvisIntentHandler = {
  canHandle: (h) =>
    Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest' &&
    Alexa.getIntentName(h.requestEnvelope) === 'AskJarvisIntent',
  async handle(h) {
    const slot = Alexa.getSlot(h.requestEnvelope, 'query');
    const userPrompt = slot && slot.value ? slot.value.trim() : '';
    if (!userPrompt) {
      return elicitNextQuestion(h.responseBuilder, 'Mujhe clear sunai nahi diya. Dobara boliye.', 'Dobara boliye.');
    }
    if (isExitCommand(userPrompt)) {
      return h.responseBuilder
        .speak(`Theek hai, alvida! Jab zaroorat ho ${ASSISTANT_NAME} ko bula lena.`)
        .withShouldEndSession(true)
        .getResponse();
    }

    const attrs = h.attributesManager.getSessionAttributes();
    const history = Array.isArray(attrs.history) ? attrs.history : [];
    try {
      const cleanReply = sanitizeForSpeech(await askGemini(userPrompt, history)) || 'Mujhe samajh nahi aaya.';
      attrs.history = [...history, { role: 'user', content: userPrompt }, { role: 'assistant', content: cleanReply }].slice(-20);
      h.attributesManager.setSessionAttributes(attrs);
      return elicitNextQuestion(h.responseBuilder, cleanReply, 'Aur kuch poochna hai?');
    } catch (err) {
      console.error('Gemini error:', err);
      const msg = err?.name === 'AbortError'
        ? 'Jawab mein thoda zyada time lag gaya. Chhota sawal phir se poochiye.'
        : 'AI server se connect karne mein dikkat aa rahi hai. Phir se try karein.';
      return elicitNextQuestion(h.responseBuilder, msg, 'Phir se boliye.');
    }
  },
};

const HelpIntentHandler = {
  canHandle: (h) =>
    Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest' &&
    Alexa.getIntentName(h.requestEnvelope) === 'AMAZON.HelpIntent',
  handle: (h) =>
    elicitNextQuestion(h.responseBuilder, 'Aap lagatar sawal pooch sakte hain. Band karne ke liye stop bol dein.', 'Boliye?'),
};

const StopIntentHandler = {
  canHandle: (h) =>
    Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest' &&
    (Alexa.getIntentName(h.requestEnvelope) === 'AMAZON.CancelIntent' ||
      Alexa.getIntentName(h.requestEnvelope) === 'AMAZON.StopIntent'),
  handle: (h) => h.responseBuilder.speak('Theek hai, alvida!').withShouldEndSession(true).getResponse(),
};

const FallbackIntentHandler = {
  canHandle: (h) =>
    Alexa.getRequestType(h.requestEnvelope) === 'IntentRequest' &&
    Alexa.getIntentName(h.requestEnvelope) === 'AMAZON.FallbackIntent',
  handle: (h) => elicitNextQuestion(h.responseBuilder, 'Mujhe samajh nahi aaya, phir se boliye.', 'Dobara boliye.'),
};

const SessionEndedRequestHandler = {
  canHandle: (h) => Alexa.getRequestType(h.requestEnvelope) === 'SessionEndedRequest',
  handle: (h) => h.responseBuilder.getResponse(),
};

const ErrorHandler = {
  canHandle: () => true,
  handle: (h, err) => {
    console.error('Skill error:', err);
    return elicitNextQuestion(h.responseBuilder, 'Kuch error aa gaya, phir se boliye.', 'Dobara boliye.');
  },
};

const skill = Alexa.SkillBuilders.custom()
  .addRequestHandlers(
    LaunchRequestHandler,
    AskJarvisIntentHandler,
    HelpIntentHandler,
    StopIntentHandler,
    FallbackIntentHandler,
    SessionEndedRequestHandler
  )
  .addErrorHandlers(ErrorHandler)
  .create();

const verifySignature = process.env.VERIFY_ALEXA_SIGNATURE !== 'false';
const adapter = new ExpressAdapter(skill, verifySignature, verifySignature);

const app = express();
app.get('/', (req, res) => res.json({ status: 'ok', assistant: ASSISTANT_NAME, model: GEMINI_MODEL }));
app.post('/', adapter.getRequestHandlers());
app.post('/alexa', adapter.getRequestHandlers());

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`Alexa Jarvis listening on ${port}`));
