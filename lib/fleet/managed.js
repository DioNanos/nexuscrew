'use strict';
// Managed AI engine registry. Definitions contain adapter/provider metadata but
// never secret values. Commands are direct argv; no shell or chat-protocol
// compatibility fallback is allowed.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const toml = require('smol-toml');
const { execFile } = require('node:child_process');
const { ENV_KEY_RE } = require('./env-key.js');
const { termuxRuntimePaths } = require('../runtime/env.js');
const { readCredentialStore, safePrivateDir } = require('./credentials.js');
const { createModelDiscovery } = require('./model-discovery.js');
const vlProfiles = require('./vl-profiles.js');
const { argomentiHookCodex, gateVersione, gatePiattaforma, EVENTI_CODEX } = require('./codex-hooks.js');
// Il budget in byte di sun_path per piattaforma: la stessa soglia del socket
// della lease, che è anche il massimo che vl accetta per il suo socket.
const { socketPathLimit } = require('./cell-lease-server.js');

const OLLAMA_CLOUD_MODELS = Object.freeze([
  'glm-5.2', 'kimi-k2.7-code', 'deepseek-v4-pro', 'minimax-m3',
  'minimax-m3.1-flash',
  'qwen3.5:397b', 'deepseek-v4-flash', 'mistral-large-3:675b', 'gemma4:31b',
  // glm-5.3-flash: disponibile su ollama.com/library (2026-08-27; glm-5.3
  // era ancora 404). Gia` usata da celle esistenti su questo engine: senza
  // voce in OLLAMA_CONTEXT il launch ricadeva sul fallback 200000 in silenzio.
  'glm-5.3-flash',
  // glm-5.3: disponibile su ollama.com/library (2026-09-05). La scheda
  // dichiara Context 1M tokens, Input Text e le badge tools/thinking/cloud.
  'glm-5.3',
  // kimi-k3: disponibile su ollama.com/library (2026-09-06). La scheda
  // dichiara Context 1M tokens, Input Text, Image e le badge vision/tools/thinking/cloud.
  // DICHIARATO 2026-09-06 https://ollama.com/library/kimi-k3
  'kimi-k3',
  // deepseek-v4.1-flash: disponibile su ollama.com/library (2026-09-11). La
  // scheda dichiara Context 1M tokens, Input Text, Image e le badge
  // tools/thinking/vision/cloud; 552B MoE (8B attivi).
  // DICHIARATO 2026-09-11 https://ollama.com/library/deepseek-v4.1-flash
  'deepseek-v4.1-flash',
  // Forme nude gemma4 e qwen3.5: MISURATE vive sull'API cloud
  // (/v1/chat/completions -> 200, official measured sample 2026-09-12: 22
  // live / 8 dead variants). Le varianti con tag servite in cloud restano
  // `gemma4:31b` e `qwen3.5:397b`: `gemma4:12b`/`gemma4:e4b` e
  // `qwen3.5:27b`/`:35b`/`:122b` sono 404 (fuori lista di proposito).
  // DICHIARATO 2026-09-12 https://ollama.com/library/gemma4
  // DICHIARATO 2026-09-12 https://ollama.com/library/qwen3.5
  'gemma4', 'qwen3.5',
]);
// Autorita' per OLLAMA_CONTEXT = IL CAMPO STRUTTURATO «Context» della scheda
// canale (ollama.com/library, fetch 2026-08-27) — NON la descrizione, che
// racconta il modello in astratto (su minimax-m3 dice 1M mentre il campo dice
// 512K). models.dev vale dove la riga provider esiste ed e' aggiornata.
// Criterio suffissi: numero esatto disponibile vince (glm-5.2 976K -> 976000;
// glm-5.3-flash 1M corroborato 1000000 da 7 provider su models.dev);
// altrimenti convenzione binaria del repo (deepseek 1M -> 1048576;
// minimax 512K -> 524288, valore pre-esistente ripristinato).
// La wire Responses nativa di Z.AI (https://api.z.ai/api/v1). Gli id e le
// finestre sono misurati sul listing reale del server (catalogo Codex-style,
// 2026-09-04): glm-5.3 e glm-5.3-flash a 1M. In questa catena non c'e'
// AnthMorph e i tool restano mcp__<server>__* (namespace_tools=false era una
// necessita' del proxy, non del backend).
const ZAI_RESPONSES_MODELS = Object.freeze(['glm-5.3', 'glm-5.3-flash']);
const ZAI_RESPONSES_CONTEXT = 1048576;
const OLLAMA_CONTEXT = Object.freeze({
  // glm-5.2: scheda «976K context» (era 1M: over-declare di 24k).
  'glm-5.2': 976000, 'kimi-k2.7-code': 262144,
  // deepseek-v4-pro: scheda «1M context» (era 524288: META' del reale).
  'deepseek-v4-pro': 1048576,
  'minimax-m3': 524288,
  // minimax-m3.1-flash: contesto dichiarato 1M (1000000); a differenza di
  // minimax-m3 (dove il campo strutturato dice 512K -> 524288) qui la scheda
  // dichiara 1M, quindi 1000000.
  'minimax-m3.1-flash': 1000000,
  'qwen3.5:397b': 262144, 'deepseek-v4-flash': 1048576,
  'mistral-large-3:675b': 262144, 'gemma4:31b': 262144,
  // glm-5.3-flash: scheda «1M context» + concorde zhipuai/zai/opencode-go.
  'glm-5.3-flash': 1000000,
  // glm-5.3: scheda «Context / 1M tokens» (2026-09-05).
  'glm-5.3': 1000000,
  // kimi-k3: scheda «Context / 1M tokens», Input Text, Image (2026-09-06).
  // DICHIARATO 2026-09-06 https://ollama.com/library/kimi-k3
  'kimi-k3': 1000000,
  // deepseek-v4.1-flash: scheda «Context / 1M tokens» (2026-09-11); come gli
  // altri deepseek vale la convenzione binaria del repo (1M -> 1048576).
  'deepseek-v4.1-flash': 1048576,
  // gemma4 (nudo, tag default `latest`): scheda «128K context window»,
  // Input Text, Image (2026-09-12); convenzione binaria 128K -> 131072.
  'gemma4': 131072,
  // qwen3.5 (nudo, tag default `latest`): scheda «256K context window»,
  // Input Text, Image (2026-09-12); come la sorella :397b, 256K -> 262144.
  'qwen3.5': 262144,
});
// Capacita' per modello OSSERVATE dalla scheda canale (ollama.com/library,
// 2026-08-27). Assenza = default conservativo (comportamento odierno, nessuna
// regressione). glm-5.3-flash e' nativamente multimodale con tools e thinking:
// senza queste voci il catalogo generato spegne vision e parallel tools anche
// a finestra corretta (il gating Image e' su model_info.input_modalities).
const OLLAMA_MODEL_CAPABILITIES = Object.freeze({
  // vision/thinking/tools: dichiarati dalla scheda. PARALLEL NON dichiarato:
  // default conservativo false finche' non misurato su device (i tool restano
  // attivi; resta spento solo l'invocarli in parallelo). Accendere dopo smoke.
  'glm-5.3-flash': Object.freeze({ input: ['text', 'image'], reasoning: true, supportsParallelToolCalls: false }),
  // glm-5.3: scheda tools/thinking/cloud, Input Text (2026-09-05). PARALLEL
  // NON dichiarato: default conservativo false finche' non misurato su device.
  'glm-5.3': Object.freeze({ input: ['text'], reasoning: true, supportsParallelToolCalls: false }),
  // kimi-k3: scheda vision/tools/thinking/cloud, Input Text, Image (2026-09-06).
  // PARALLEL NON dichiarato: default conservativo false finche' non misurato su device.
  // DICHIARATO 2026-09-06 https://ollama.com/library/kimi-k3
  'kimi-k3': Object.freeze({ input: ['text', 'image'], reasoning: true, supportsParallelToolCalls: false }),
  // deepseek-v4.1-flash: scheda tools/thinking/vision/cloud, Input Text, Image
  // (2026-09-11). PARALLEL NON dichiarato: default conservativo false finche'
  // non misurato su device.
  'deepseek-v4.1-flash': Object.freeze({ input: ['text', 'image'], reasoning: true, supportsParallelToolCalls: false }),
  // gemma4: badge vision/tools/thinking/audio/cloud (2026-09-12); scheda Input
  // Text, Image. PARALLEL NON dichiarato: default conservativo false.
  'gemma4': Object.freeze({ input: ['text', 'image'], reasoning: true, supportsParallelToolCalls: false }),
  // qwen3.5: badge vision/tools/thinking/cloud (2026-09-12); scheda Input
  // Text, Image. PARALLEL NON dichiarato: default conservativo false.
  'qwen3.5': Object.freeze({ input: ['text', 'image'], reasoning: true, supportsParallelToolCalls: false }),
});
// Descrittori dell'engine ollama-cloud per la generazione del catalogo client:
// stessa forma dei descrittori custom/PI (id, label, contextWindow, input,
// reasoning, supportsParallelToolCalls).
function ollamaCloudCatalogModels() {
  return OLLAMA_CLOUD_MODELS.map((id) => {
    const cap = OLLAMA_MODEL_CAPABILITIES[id] || {};
    return Object.freeze({
      id, label: id,
      contextWindow: ollamaContextFor(id),
      input: Object.freeze([...(cap.input || ['text'])]),
      reasoning: cap.reasoning === true,
      supportsParallelToolCalls: cap.supportsParallelToolCalls === true,
    });
  });
}
// Lo stesso modello si scrive con o senza tag ('deepseek-v4-flash' e
// 'deepseek-v4-flash:0731'). Si prova prima la chiave esatta, perche' nella
// mappa ci sono nomi in cui il tag fa parte dell'identita' del modello
// ('qwen3.5:397b'), e solo dopo si ricade sul nome base. Troncare sempre al
// primo ':' romperebbe proprio quelle voci.
function ollamaContextFor(model) {
  const key = String(model || '');
  return OLLAMA_CONTEXT[key] ?? OLLAMA_CONTEXT[key.split(':')[0]];
}
// Claude Code accetta CLAUDE_CODE_AUTO_COMPACT_WINDOW al massimo 1.000.000:
// sopra quel valore avverte a ogni avvio e usa comunque il massimo. Il tetto
// vale SOLO sul valore passato a Claude Code (catalogo e codex-vl restano
// sulla finestra reale dichiarata); le finestre piccole NON si alzano — una
// finestra di compattazione più grande del contesto reale farebbe sforare il
// modello — e non esiste né un minimo né un ripiego. Qualunque valore che non
// sia un intero positivo passa com'era (stesso valore e stesso tipo).
const TETTO_FINESTRA_COMPATTAZIONE = 1000000;
function tettoFinestraCompattazione(value) {
  const n = typeof value === 'number' ? value
    : (typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : NaN);
  if (!Number.isSafeInteger(n) || n <= 0 || n <= TETTO_FINESTRA_COMPATTAZIONE) return value;
  return typeof value === 'number' ? TETTO_FINESTRA_COMPATTAZIONE : String(TETTO_FINESTRA_COMPATTAZIONE);
}
// Rinomini di modello, dichiarati in UN posto solo.
//
// Un fornitore che promuove un preview a stabile cambia l'id, e con
// `strictModels` un id non piu' in catalogo NON e' un avviso: e' una cella che
// non parte. Le due celle configurate con `qwen3.8-max-preview` si sarebbero
// fermate al primo avvio dopo l'aggiornamento, senza che nulla dicesse
// perche'.
//
// L'alias risolve il nome vecchio e restituisce quello NUOVO, quindi la
// configurazione converge da sola alla prima riscrittura invece di restare
// indietro per sempre.
const MODEL_ALIASES = Object.freeze({
  'qwen3.8-max-preview': 'qwen3.8-max',
});

// Modelli dichiarati in configurazione, indicizzati per PROFILO gestito. La
// dichiarazione e' per profilo e non per fornitore: gli elenchi di Alibaba per
// Claude e per Codex differiscono davvero, e generalizzare creerebbe
// combinazioni che non esistono.
// `extraModels` e' indicizzata per ENGINE ID (e' la chiave con cui
// definitions.js e `extraModelsFrom` la costruiscono), non per profilo: per un
// engine custom `profile.id` e' la chiave condivisa (`codex-vl.custom`) e con
// quella sola un modello dichiarato per QUELL'engine non viene mai visto.
// La ricerca prova prima l'ID dell'engine e ricade sul profilo: un engine che
// dichiara i propri modelli li trova, e una dichiarazione legacy fatta sul
// profilo continua a valere.
function declaredFor(extraModels, profileId, model, engineId = null) {
  if (!extraModels || typeof extraModels.get !== 'function') return false;
  const keys = engineId && engineId !== profileId ? [engineId, profileId] : [profileId];
  return keys.some((k) => {
    const set = extraModels.get(k);
    return !!(set && typeof set.has === 'function' && set.has(model));
  });
}

// Dalle definizioni alla mappa che il gate si aspetta. Sta qui e non nei
// chiamanti perche' ognuno di loro la ricostruirebbe a modo suo, e basta che
// uno la dimentichi perche' un modello dichiarato smetta di essere valido
// proprio nel punto che conta — l'avvio.
//
// Map<engine, Map<id, model>> — porta il descrittore intero, non solo
// l'id (stesso motivo del commento gemello in definitions.js: extraModels e'
// costruita due volte, una dentro parseDefinitions per il parsing, una qui per
// il runtime che rilegge le definizioni gia' salvate; le due DEVONO restare
// nella stessa forma).
function extraModelsFrom(defs) {
  const map = new Map();
  for (const m of (defs && Array.isArray(defs.models) ? defs.models : [])) {
    if (!m || typeof m.engine !== 'string' || typeof m.id !== 'string') continue;
    if (!map.has(m.engine)) map.set(m.engine, new Map());
    map.get(m.engine).set(m.id, m);
  }
  return map;
}

// I descrittori dichiarati per UN profilo (client.provider, es.
// 'codex-vl.custom'), come array. Chi ha bisogno solo del catalogo dei
// modelli (customCatalogFor, writePiProviderExtension) chiama questa; chi ha
// bisogno solo di validare un id (declaredFor) continua a usare extraModels
// direttamente — due bisogni diversi sulla STESSA struttura, non due copie.
// Stessa chiave di `declaredFor` — prima l'ID dell'engine, poi il
// profilo. L'unione deduplica per `id`: se lo stesso id compaia sia sotto
// l'engine sia sotto il profilo e' lo stesso modello, e il catalogo non deve
// contenerlo due volte.
function declaredModelsFor(extraModels, profileId, engineId = null) {
  if (!extraModels || typeof extraModels.get !== 'function') return [];
  const keys = engineId && engineId !== profileId ? [engineId, profileId] : [profileId];
  const out = [];
  const seen = new Set();
  for (const k of keys) {
    const byId = extraModels.get(k);
    if (!byId || typeof byId.values !== 'function') continue;
    for (const m of byId.values()) {
      if (m && m.id != null && !seen.has(m.id)) { seen.add(m.id); out.push(m); }
    }
  }
  return out;
}

function canonicalModel(model) {
  const key = String(model || '');
  return Object.hasOwn(MODEL_ALIASES, key) ? MODEL_ALIASES[key] : model;
}

// On `vl.native` without a fixed profile the chosen value is a profile SELECTOR,
// not a model name: the node's profile ids match exactly and case-sensitively,
// so the model aliases above must never rewrite it (a legacy model name can be
// the id of a different profile). Every other client and every remote variant
// keeps the alias.
function opaqueVlSelector(client, provider, vlProfile) {
  return client === 'vl' && provider === 'native' && !vlProfile;
}

const ALIBABA_TOKEN_PLAN_MODELS = Object.freeze([
  'qwen3.8-max', 'qwen3.7-plus', 'qwen3.7-max',
  'qwen3.6-flash', 'glm-5.2', 'deepseek-v4-pro',
]);
const ALIBABA_CODEX_MODELS = Object.freeze([
  'qwen3.8-max', 'qwen3.7-max', 'qwen3.7-plus', 'qwen3.6-flash',
]);
const ALIBABA_TOKEN_PLAN_CONTEXT = 983616;
const ZERO_COST = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const ALIBABA_PI_MODELS = Object.freeze([
  Object.freeze({
    id: 'qwen3.8-max', name: 'qwen3.8-max', api: 'openai-responses',
    reasoning: true, thinkingLevelMap: { low: 'low', high: 'high', xhigh: 'xhigh' },
    input: ['text', 'image'], contextWindow: ALIBABA_TOKEN_PLAN_CONTEXT, maxTokens: 131072,
    cost: ZERO_COST,
  }),
  Object.freeze({
    id: 'qwen3.7-plus', name: 'qwen3.7-plus', api: 'openai-responses', reasoning: false,
    input: ['text', 'image'], contextWindow: 1000000, maxTokens: 65536, cost: ZERO_COST,
  }),
  Object.freeze({
    id: 'qwen3.7-max', name: 'qwen3.7-max', api: 'openai-responses', reasoning: false,
    input: ['text'], contextWindow: 1000000, maxTokens: 65536, cost: ZERO_COST,
  }),
  Object.freeze({
    id: 'qwen3.6-flash', name: 'qwen3.6-flash', api: 'openai-responses', reasoning: false,
    input: ['text', 'image'], contextWindow: 1000000, maxTokens: 32768, cost: ZERO_COST,
  }),
  Object.freeze({
    id: 'glm-5.2', name: 'glm-5.2', api: 'openai-completions', reasoning: false,
    input: ['text'], contextWindow: 1000000, maxTokens: 16384, cost: ZERO_COST,
    compat: { thinkingFormat: 'openai', requiresReasoningContentOnAssistantMessages: true },
  }),
  Object.freeze({
    id: 'deepseek-v4-pro', name: 'deepseek-v4-pro', api: 'openai-completions', reasoning: false,
    input: ['text'], contextWindow: 163840, maxTokens: 32768, cost: ZERO_COST,
    compat: { thinkingFormat: 'openai', requiresReasoningContentOnAssistantMessages: true },
  }),
]);

// OpenCode Go: un abbonamento unico dietro TRE wire, non un provider uniforme.
//
// La documentazione ufficiale assegna a ciascun modello un solo endpoint, ma il
// gateway traduce: gli elenchi qui sotto sono MISURATI coppia per coppia il
// 2026-08-11 (25 ID live x 3 wire, piu' una seconda passata sulle celle fallite
// per distinguere il rifiuto di wire dal payload perso in traduzione).
//
// Cosa NON e' in elenco, e perche' non e' una svista:
//  - kimi-*, mimo-v2.5*, hy3 fuori da Messages/Responses: il gateway inoltra
//    un payload vuoto e l'upstream risponde "messages must not be empty". E' un
//    difetto loro, reversibile senza preavviso: se un giorno rispondono, l'id
//    si dichiara per quell'engine senza toccare il codice.
//  - deepseek-v4-pro: MISURATO 2026-08-13 sul gateway opencode.ai/zen/go ->
//    200 su /v1/responses (status=completed) e 200 su /v1/messages
//    (stop_reason=end_turn), auth x-api-key. DeepSeek ha aggiunto la Responses
//    API a v4-pro il 13/08 (l'11/08 era escluso: "messages must not be empty"):
//    per questo ora entra in MESSAGES e RESPONSES. Se smettesse di rispondere,
//    andrebbe rimosso di nuovo — e questo commento va tenuto allineato al codice.
//  - mimo-v2-pro e mimo-v2-omni: deprecati dall'upstream ("migrate to
//    xiaomi/mimo-v2.5*"). hy3-preview: "Model is unavailable".
//    Il catalogo live li pubblicizza comunque; qui non entrano.
//  - grok-4.5 solo su Responses: su Chat risponde 503 e Messages lo rifiuta
//    esplicitamente ("not supported for format anthropic"). Dal 2026-08-27
//    l'id in elenco e` grok-4.6 (stessi limiti misurati su models.dev); il
//    commento sopra conserva la misura storica fatta su 4.5.
//  - deepseek-v4-flash-vision-exp: MISURATO 2026-08-24 sul gateway
//    opencode.ai/zen/go -> 200 su tutti e tre i wire (Responses
//    status=completed, Messages stop_reason=end_turn, Chat finish_reason=stop).
//    E' l'unico id di questo provider che accetta IMMAGINI, quindi la misura
//    che conta non e' il 200: e' stata fatta mandando un PNG e chiedendo il
//    colore, due volte con due colori diversi (rosso -> "Rosso", verde ->
//    "verde") e su tutte e tre le wire. Un solo colore non avrebbe distinto
//    "ha visto l'immagine" da "ha indovinato". Formati immagine per wire:
//    Messages `source.base64`, Chat `image_url` data URI, Responses
//    `input_image`.
//
//  DELTA 2026-09-12 («a segnale»): il piano Go non genera oggi
//  (401 CreditsError su ogni generazione, chiave valida solo sul listing
//  /models -> 200). Le aggiunte qui sotto NON sono misure e2e: sono
//  SIGNAL-ONLY — nessun rifiuto di formato osservato sul gateway
//  (CreditsError = wire accettata, crediti mancati dopo) e id presenti sia
//  sul listing gateway (37) sia nella CLI `opencode models` 1.2.6 (27).
//  eccezione: `qwen3.8-flash` rifiuta Responses con ModelError «format
//  openai» (misurato 2026-09-12): entra SOLO in MESSAGES e CHAT.
//  Rimossi i deprecated `glm-5`, `kimi-k2.5`, `minimax-m2.5`,
//  `qwen3.5-plus`: status=deprecated upstream, assenti dalla CLI 1.2.6
//  (sul gateway restano solo come listing). Storico LIMITS conservato nel
//  commento della tabella.
const OPENCODE_GO_MESSAGES_MODELS = Object.freeze([
  // Misurati e2e 2026-08-11 (matrice completa nel commento sopra):
  'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro',
  'glm-5.2', 'glm-5.1', 'minimax-m3', 'minimax-m3.1-flash', 'minimax-m2.7',
  'qwen3.8-max', 'qwen3.7-max', 'qwen3.7-plus', 'qwen3.6-plus',
  // Signal-only 2026-09-12 (CreditsError, nessun rifiuto formato):
  'glm-5.3', 'glm-5.3-flash', 'longcat-2.0', 'deepseek-v4.1-flash',
  'hy4-preview', 'qwen3.8-flash',
]);
const OPENCODE_GO_RESPONSES_MODELS = Object.freeze([
  // Misurati e2e 2026-08-11:
  'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro',
  'gpt-5.6-luna', 'grok-4.6', 'glm-5.2', 'glm-5.1',
  // Signal-only 2026-09-12. qwen3.8-flash ESCLUSO di proposito: Responses
  // rifiutata (ModelError «format openai», misurato 2026-09-12).
  'glm-5.3', 'glm-5.3-flash', 'longcat-2.0', 'deepseek-v4.1-flash',
  'hy4-preview',
]);
const OPENCODE_GO_CHAT_MODELS = Object.freeze([
  // Misurati e2e 2026-08-11:
  'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro',
  'glm-5.2', 'glm-5.1', 'kimi-k3', 'kimi-k2.7-code', 'kimi-k2.6',
  'minimax-m3', 'minimax-m3.1-flash', 'minimax-m2.7', 'qwen3.8-max', 'qwen3.7-max',
  'qwen3.7-plus', 'qwen3.6-plus', 'mimo-v2.5', 'mimo-v2.5-pro', 'hy3',
  'gpt-5.6-luna',
  // Signal-only 2026-09-12:
  'glm-5.3', 'glm-5.3-flash', 'longcat-2.0', 'deepseek-v4.1-flash',
  'hy4-preview', 'qwen3.8-flash',
]);
const OPENCODE_GO_ANTHROPIC_ROOT = 'https://opencode.ai/zen/go';
const OPENCODE_GO_API_BASE = 'https://opencode.ai/zen/go/v1';

// Limiti dichiarati dal catalogo models.dev per il provider `opencode-go`,
// trascritti il 2026-08-11. Sono l'unica fonte autorevole che abbiamo per il
// contesto: il preflight misura quali coppie wire/modello rispondono, non
// quanto contesto reggono. Senza questi numeri il client sceglie un default
// suo — per Codex il catalogo e' proprio cio' che glielo dice, e per Claude
// l'assenza significa compattare a una soglia che non c'entra col modello.
//
// Restano numeri DICHIARATI, non misurati da noi: se un modello si comporta
// come se ne avesse meno, il sospetto va qui prima che sul client.
// Storico rimosso il 2026-09-12 (id deprecated, fuori CLI 1.2.6): glm-5
// 202752/32768 · kimi-k2.5 262144/65536 · minimax-m2.5 204800/65536 ·
// qwen3.5-plus 262144/65536. Rollback: reinserirli qui e nelle tre liste.
const OPENCODE_GO_LIMITS = Object.freeze({
  'deepseek-v4-flash': { context: 1000000, output: 384000 },
  'deepseek-v4-flash-vision-exp': { context: 1000000, output: 384000 },
  'deepseek-v4-pro': { context: 1000000, output: 384000 },
  'glm-5.2': { context: 1000000, output: 131072 },
  'glm-5.1': { context: 202752, output: 32768 },
  'kimi-k3': { context: 1048576, output: 131072 },
  'kimi-k2.7-code': { context: 262144, output: 262144 },
  'kimi-k2.6': { context: 262144, output: 65536 },
  'minimax-m3': { context: 1000000, output: 131072 },
  'minimax-m3.1-flash': { context: 1000000, output: 131072 },
  'minimax-m2.7': { context: 204800, output: 131072 },
  'qwen3.8-max': { context: 1000000, output: 131072 },
  'qwen3.7-max': { context: 1000000, output: 65536 },
  'qwen3.7-plus': { context: 1000000, output: 65536 },
  'qwen3.6-plus': { context: 1000000, output: 65536 },
  'mimo-v2.5': { context: 1000000, output: 128000 },
  'mimo-v2.5-pro': { context: 1048576, output: 128000 },
  // hy3: NON allineato a models.dev (che ora dichiara output 128000):
  // fonte divergente, resta il valore trascritto 2026-08-11 finche' non
  // ricontrollato alla fonte. (divergenza segnalata in referto del 2026-09-12)
  hy3: { context: 256000, output: 64000 },
  'gpt-5.6-luna': { context: 1050000, output: 128000 },
  // grok-4.5 -> grok-4.6 (2026-08-27): id aggiornato al modello reale;
  // limiti confermati da models.dev (xai e opencode-go: 500000/500000).
  'grok-4.6': { context: 500000, output: 500000 },
  // --- DICHIARATI models.dev 2026-09-12, NON misurati da noi: il piano Go
  // rispondeva 401 CreditsError a ogni generazione il 2026-09-12, quindi
  // nessun numero qui sotto e' stato verificato sul comportamento reale.
  // Wire: nessun rifiuto di formato osservato (signal-only), tranne
  // qwen3.8-flash su Responses (ModelError «format openai», misurato).
  'deepseek-v4.1-flash': { context: 1000000, output: 384000 },
  'glm-5.3': { context: 1000000, output: 131072 },
  'glm-5.3-flash': { context: 1000000, output: 131072 },
  'longcat-2.0': { context: 1000000, output: 131072 },
  'qwen3.8-flash': { context: 1000000, output: 131072 },
  'hy4-preview': { context: 1024000, output: 64000 },
});

function opencodeGoContextFor(model) {
  return OPENCODE_GO_LIMITS[String(model || '')]?.context;
}

// Descrittori per l'estensione Pi generata. `compat` viene applicato SOLO ai
// due id per cui il repo lo dichiara gia' altrove sulla stessa wire
// (`pi.alibaba-token-plan`): sono gli stessi modelli su un gateway diverso,
// quindi e' riuso di una dichiarazione esistente. Sugli altri non c'e'
// precedente e non si estrapola.
const OPENCODE_GO_PI_COMPAT = Object.freeze(['glm-5.2', 'deepseek-v4-pro']);
// Gli id di questo provider che accettano immagini. Vive qui e non dentro il
// map perche' la stessa domanda la fa anche il catalogo JSON
// (`input_modalities`): due copie che divergono in silenzio sarebbero una cella
// che dichiara di vedere e un client che non gli manda mai un'immagine.
const OPENCODE_GO_VISION = Object.freeze(new Set(['deepseek-v4-flash-vision-exp']));
const OPENCODE_GO_PI_MODELS = Object.freeze(OPENCODE_GO_CHAT_MODELS.map((id) => Object.freeze({
  id,
  name: id,
  api: 'openai-completions',
  reasoning: false,
  input: OPENCODE_GO_VISION.has(id) ? ['text', 'image'] : ['text'],
  contextWindow: OPENCODE_GO_LIMITS[id].context,
  maxTokens: OPENCODE_GO_LIMITS[id].output,
  cost: ZERO_COST,
  ...(OPENCODE_GO_PI_COMPAT.includes(id)
    ? { compat: { thinkingFormat: 'openai', requiresReasoningContentOnAssistantMessages: true } }
    : {}),
})));

const CUSTOM_KEYS = ['displayName', 'protocol', 'baseUrl', 'envKey', 'providerId'];
// VL-only engine fields (client 'vl'): resolved/validated at launch in the vl
// branch of resolveManagedEngine, shaped here. See the vl section of
// normalizeManagedSpec for the shape contract of each.
const VL_KEYS = ['vlBinary', 'vlProfile', 'vlConfigFile', 'effort'];
// VL_* env names that belong to the ENGINE's own choice channels (variant,
// profile, model, effort, prompt file). An envPassthrough carrying one of
// these would silently FIGHT the composed decision: the passthrough loop runs
// after the vl branch, so its value would win over the operator's explicit
// engine choice. For the client vl these names are refused in passthrough —
// the operator declares the ENGINE field, not the env name. VL_API_KEY and the
// key names read by the runtime's config pass normally, by name, as always.
const VL_OWNED_ENV = new Set(['VL_PROVIDER', 'VL_BASE_URL', 'VL_MODEL', 'VL_EFFORT', 'VL_SYSTEM_APPEND_FILE']);
// The per-cell XDG trio (XDG_STATE_HOME / XDG_DATA_HOME / XDG_CONFIG_HOME).
// For the client vl these ARE the cell identity on the runtime host: the
// runtime derives from them the server root, the control socket and the
// session directory, so a shared value means a shared state tree. NexusCrew
// composes them per cell (ensureVlCellDirs), therefore a passthrough
// carrying one of these names is a way to defeat the per-cell identity: the
// passthrough loop runs AFTER the vl branch, so its value would win in
// silence and two cells would share one directory. For the client vl these
// names are refused in passthrough, and the final assignment is protected.
const VL_CELL_DIR_ENV = new Set(['XDG_STATE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']);
// Campi qwen RITIRATI (0.9.83, decisione «solo Qwen 0.x»): qwenBinary e
// qwenConfigDir non sono piu' accettati in NESSUNA forma — valore, stringa
// vuota, null, entrambi, qualunque client. NON stanno in MANAGED_KEYS: la
// loro presenza e' rifiutata PRIMA della generica validazione delle chiavi
// ignote, con una diagnostica che NOMINA il campo (un campo ignorato in
// silenzio farebbe partire un `qwen` del PATH mentre l'operatore crede di
// averne dichiarato un altro). Le stringhe restano solo nei rifiuti, nella
// nota di compatibilita' dei documenti e nelle prove negative dei test.
const QWEN_RETIRED_KEYS = ['qwenBinary', 'qwenConfigDir'];
const MANAGED_KEYS = new Set(['client', 'provider', 'credentialProfile', 'model', 'permissionPolicy', 'credentialSourcePolicy', 'envPassthrough', ...CUSTOM_KEYS, ...VL_KEYS]);
// Massimo numero di nomi in `envPassthrough`. L'allowlist e' opt-in e per
// nome, mai un passthrough in blocco: un tetto basso ferma una lista incontrollata.
const MAX_ENV_PASSTHROUGH = 32;
const CODEX_APP_SERVER_IDENTITY_REQUIRED = 'CODEX_APP_SERVER_IDENTITY_REQUIRED';
const CODEX_APP_SERVER_IDENTITY_REQUIRED_DEFAULT = '1';
// Explicit credential source policy. Default 'auto' preserves the legacy
// resolution order (runtime -> store -> shell -> key files -> legacy) so a
// Pre- fleet.json migrates no-op: no existing cell changes resolution.
const CREDENTIAL_SOURCES = Object.freeze(['environment', 'nexuscrew-store', 'auto']);
// I valori che `credential().source` puo' assumere, e che escono verso la UI in
// `describeManaged().credentialSource` / `describeCatalogCredential()`. La UI li
// rende con la chiave `fleet-credential-source-<valore>`, e `t()` su chiave
// assente restituisce LA CHIAVE: un valore nuovo senza traduzione si vede a
// schermo come stringa tecnica. Questa lista e' l'ancora della sonda in
// tests/i18n.test.js — la parita' fra le tre lingue e' gia' garantita da un
// altro test, qui si garantisce la COPERTURA dei valori che il backend produce.
// Chi aggiunge un valore in credential() aggiunge una riga qui e la stringa nei
// tre dizionari, oppure il gate lo ferma.
// Le origini sono DISTINTE perche' l'operatore deve poterle distinguere: prima
// `providers.zsh`, i due file di chiavi e il file legacy si presentavano tutti
// come `compatibility`, e chi guardava non poteva sapere chi avesse fornito la
// chiave — ne' se erano due a fornirla, con valori diversi. `compatibility`
// resta nell'elenco come alias di lettura: non e' piu' prodotto, ma un client
// vecchio puo' ancora riceverlo e deve avere la sua stringa.
const CREDENTIAL_SOURCE_VALUES = Object.freeze([
  'login', 'none', 'environment', 'nexuscrew-store', 'local',
  'providers-shell', 'keys-file', 'secure-file', 'legacy',
  'compatibility', 'missing', 'unreadable',
]);
// Etichette dei client in minuscolo: il nome
// mostrato e' il client stesso. La normalizzazione vale in uscita (payload,
// UI, tool MCP); il testo scritto a mano nel fleet.json resta nel file cosi'
// com'e' e viene mostrato in minuscolo dal punto di uscita del payload.
const CLIENT_LABELS = Object.freeze({ claude: 'claude', codex: 'codex', 'codex-vl': 'codex-vl', grok: 'grok', vl: 'vl', pi: 'pi', qwen: 'qwen', opencode: 'opencode', agy: 'agy', kimi: 'kimi', shell: 'shell' });
// Client "standard" nell'ordine voluto dall'operatore (2026-10-17). E' LA
// lista: il campo calcolato `standard` del payload delle definizioni, il rango
// di ordinaEngine(), l'ordine del seed e l'enum client dello schema derivano
// tutti da qui. I client fuori lista (vl, kimi, custom...) sono supportati:
// chiudono l'elenco in ordine stabile, mai buttati via.
const CLIENT_ORDER = Object.freeze(['claude', 'codex-vl', 'codex', 'pi', 'qwen', 'opencode', 'agy', 'grok', 'shell']);
// Il client di un engine: managed.client quando c'e' (engine gestiti), primo
// segmento dell'id altrimenti (claude.hosted -> claude): cosi' i derivati
// restano attaccati al loro client anche quando nascono come id.
function engineClient(engine) {
  if (engine && engine.managed && typeof engine.managed.client === 'string' && engine.managed.client) return engine.managed.client;
  if (engine && typeof engine.id === 'string' && engine.id) return engine.id.split('.')[0];
  return '';
}
// Ordine di SOLA LETTURA: nessun fleet.json viene riscritto. Rango del client
// secondo CLIENT_ORDER, a parita' di rango resta l'ordine di inserimento
// (Array#sort e' stabile da ES2019); i client fuori lista chiudono l'array.
function ordinaEngine(engines) {
  if (!Array.isArray(engines)) return engines;
  const rank = new Map(CLIENT_ORDER.map((client, index) => [client, index]));
  return [...engines].sort((a, b) => {
    const ra = rank.get(engineClient(a));
    const rb = rank.get(engineClient(b));
    return (ra === undefined ? CLIENT_ORDER.length : ra) - (rb === undefined ? CLIENT_ORDER.length : rb);
  });
}
function isStandardClient(client) {
  return typeof client === 'string' && CLIENT_ORDER.includes(client);
}
const PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;

function validBaseUrl(value) {
  if (typeof value !== 'string' || value.length > 512 || /\s|[\x00-\x1f\x7f]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && !parsed.username && !parsed.password && !parsed.hash;
  } catch (_) { return false; }
}

// Z.AI on Claude Code. The default and the selectable models are declared
// once: the catalog entry and its two legacy profiles must not diverge. The
// older ids stay selectable on purpose: a key that cannot move to the newer
// model keeps its explicit choice, and rollback must not need a code change.
// No alias maps an older id to a newer one.
const ZAI_CLAUDE_DEFAULT_MODEL = 'glm-5.4[1m]';
const ZAI_CLAUDE_MODELS = Object.freeze(['glm-5.4[1m]', 'glm-5.3[1m]', 'glm-5.2[1m]', 'glm-5.3-flash']);
// On these models the Z.AI endpoint refuses a tool result whose content is only
// tool references (400, code 1210), and tool search makes the CLI send that
// form: tool search is switched off on exactly these models. Bare ids: the
// `[1m]` suffix is the CLI's window flag and does not change the model. Remove
// the switch (in the generic Claude branch) when the endpoint accepts that form
// again on these models.
const ZAI_CLAUDE_TOOL_SEARCH_OFF = Object.freeze(['glm-5.3', 'glm-5.2', 'glm-5.1', 'glm-5']);

const CATALOG = Object.freeze([
  // L'ordine di questo array e' semantica contrattuale, non estetica: guida il
  // menu client (prima apparizione di ogni client) e il menu provider dentro un
  // client (ordine dell'array), entrambi via publicCatalog che preserva l'ordine.
  // Ordine client: claude -> codex-vl -> codex -> grok -> vl -> pi -> agy -> kimi
  // -> shell. Dentro ogni client: native/login -> subscription (alibaba-token-
  // plan, kimi-code, zai) -> cloud (openrouter, ollama-cloud, bedrock, vertex,
  // foundry) -> local (ollama, lmstudio) -> custom. Le voci legacy chiudono
  // l'array in una sezione separata. claude.native resta il primo default.

  // Claude Code
  { id: 'claude.native', client: 'claude', provider: 'native', label: 'Anthropic / Claude account', auth: 'login', endpoint: 'Anthropic account', protocol: 'anthropic_messages', rc: true, default: true, core: true },
  { id: 'claude.alibaba-token-plan', client: 'claude', provider: 'alibaba-token-plan', label: 'Alibaba Token Plan Personal', auth: 'ALIBABA_CODE_API_KEY', endpoint: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic', protocol: 'anthropic_messages', model: 'qwen3.8-max', models: ALIBABA_TOKEN_PLAN_MODELS, strictModels: true, core: true, notice: 'alibaba-token-plan' },
  { id: 'claude.kimi-code', client: 'claude', provider: 'kimi-code', label: 'Kimi Code', auth: 'KIMI_API_KEY', endpoint: 'https://api.kimi.com/coding/', protocol: 'anthropic_messages', model: 'k3[1m]', models: ['k3', 'k3[1m]', 'kimi-for-coding', 'kimi-for-coding-highspeed'], strictModels: true, core: true, notice: 'claude-kimi-code' },
  // Z.AI on Claude Code. The `[1m]` suffix is the CLI's window flag: it is
  // removed before the HTTP request, where a literal `glm-5.3[1m]` is rejected
  // (code 1214, measured). The default moved to glm-5.4[1m] because the
  // endpoint refuses tool results made only of tool references on the older
  // models. The default and the list come from the two constants above the
  // catalog, so this entry and its legacy profiles stay aligned.
  { id: 'claude.zai', client: 'claude', provider: 'zai', label: 'Z.AI', auth: 'dynamic', credentialEnv: true, defaultEnvKey: 'ZAI_API_KEY', endpoint: 'https://api.z.ai/api/anthropic', protocol: 'anthropic_messages', model: ZAI_CLAUDE_DEFAULT_MODEL, models: ZAI_CLAUDE_MODELS, core: true },
  // OpenCode Go su Claude parla Anthropic Messages, e la wire accetta SOLO
  // `x-api-key`: con `Authorization: Bearer` risponde 401 AuthError. Per questo
  // l'endpoint e' la root senza `/v1` (il client aggiunge `/v1/messages`) e il
  // launch valorizza ANTHROPIC_API_KEY, non ANTHROPIC_AUTH_TOKEN come Z.AI.
  { id: 'claude.opencode-go', client: 'claude', provider: 'opencode-go', label: 'OpenCode Go', auth: 'OPENCODE_API_KEY', endpoint: OPENCODE_GO_ANTHROPIC_ROOT, protocol: 'anthropic_messages', model: 'deepseek-v4-flash', models: OPENCODE_GO_MESSAGES_MODELS, strictModels: true, core: true },
  { id: 'claude.openrouter', client: 'claude', provider: 'openrouter', label: 'OpenRouter', auth: 'OPENROUTER_API_KEY', endpoint: 'https://openrouter.ai/api', protocol: 'anthropic_messages', requiresModel: true, core: true, notice: 'claude-openrouter' },
  { id: 'claude.ollama-cloud', client: 'claude', provider: 'ollama-cloud', label: 'Ollama Cloud', auth: 'OLLAMA_API_KEY', endpoint: 'https://ollama.com', protocol: 'anthropic_messages', model: 'deepseek-v4.1-flash', models: OLLAMA_CLOUD_MODELS, legacySecrets: true, core: true },
  { id: 'claude.bedrock', client: 'claude', provider: 'bedrock', label: 'Amazon Bedrock', auth: 'login', endpoint: 'AWS Bedrock', protocol: 'anthropic_messages', core: true, providerEnv: { CLAUDE_CODE_USE_BEDROCK: '1' } },
  { id: 'claude.vertex', client: 'claude', provider: 'vertex', label: 'Google Vertex AI', auth: 'login', endpoint: 'Google Vertex AI', protocol: 'anthropic_messages', core: true, providerEnv: { CLAUDE_CODE_USE_VERTEX: '1' } },
  { id: 'claude.foundry', client: 'claude', provider: 'foundry', label: 'Microsoft Foundry', auth: 'login', endpoint: 'Microsoft Foundry', protocol: 'anthropic_messages', core: true, providerEnv: { CLAUDE_CODE_USE_FOUNDRY: '1' } },
  { id: 'claude.ollama', client: 'claude', provider: 'ollama', label: 'Ollama local', auth: 'none', endpoint: 'http://127.0.0.1:11434', protocol: 'anthropic_messages', core: true },
  { id: 'claude.custom', client: 'claude', provider: 'custom', label: 'Custom Anthropic-compatible', auth: 'dynamic', protocol: 'anthropic_messages', protocols: ['anthropic_messages'], custom: true, core: true },

  // Codex-VL (fork Vivling, Responses). OpenAI Responses e' l'unica wire API
  // remota custom. Ora precede codex (client primario del fork) in prima
  // apparizione: il seed cambia ordine (non insieme) rispetto a 0.8.55.
  { id: 'codex-vl.native', client: 'codex-vl', provider: 'native', label: 'OpenAI / ChatGPT account', auth: 'login', endpoint: 'OpenAI account', protocol: 'openai_responses', default: true, core: true },
  { id: 'codex-vl.alibaba-token-plan', client: 'codex-vl', provider: 'alibaba-token-plan', label: 'Alibaba Token Plan Personal', auth: 'ALIBABA_CODE_API_KEY', endpoint: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1', protocol: 'openai_responses', model: 'qwen3.8-max', models: ALIBABA_CODEX_MODELS, strictModels: true, core: true, notice: 'alibaba-token-plan' },
  { id: 'codex-vl.opencode-go', client: 'codex-vl', provider: 'opencode-go', label: 'OpenCode Go', auth: 'OPENCODE_API_KEY', endpoint: OPENCODE_GO_API_BASE, protocol: 'openai_responses', model: 'deepseek-v4-flash', models: OPENCODE_GO_RESPONSES_MODELS, strictModels: true, core: true },
  { id: 'codex-vl.openrouter', client: 'codex-vl', provider: 'openrouter', label: 'OpenRouter', auth: 'OPENROUTER_API_KEY', endpoint: 'https://openrouter.ai/api/v1', protocol: 'openai_responses', requiresModel: true, core: true, notice: 'codex-openrouter' },
  { id: 'codex-vl.ollama-cloud', client: 'codex-vl', provider: 'ollama-cloud', label: 'Ollama Cloud', auth: 'OLLAMA_API_KEY', endpoint: 'https://ollama.com/v1', protocol: 'openai_responses', model: 'deepseek-v4.1-flash', models: OLLAMA_CLOUD_MODELS, legacySecrets: true, core: true },
  { id: 'codex-vl.zai-a', client: 'codex-vl', provider: 'zai-a', label: 'Z.AI A (Responses nativo)', auth: 'ZAI_API_KEY_A', endpoint: 'https://api.z.ai/api/v1', protocol: 'openai_responses', model: 'glm-5.3', models: ZAI_RESPONSES_MODELS, strictModels: true, core: true },
  { id: 'codex-vl.zai-p', client: 'codex-vl', provider: 'zai-p', label: 'Z.AI P (Responses nativo)', auth: 'ZAI_API_KEY_P', endpoint: 'https://api.z.ai/api/v1', protocol: 'openai_responses', model: 'glm-5.3', models: ZAI_RESPONSES_MODELS, strictModels: true, core: true },
  { id: 'codex-vl.openai-api', client: 'codex-vl', provider: 'openai-api', label: 'OpenAI API', auth: 'OPENAI_API_KEY', endpoint: 'https://api.openai.com/v1', protocol: 'openai_responses', core: true },
  { id: 'codex-vl.ollama', client: 'codex-vl', provider: 'ollama', label: 'Ollama local', auth: 'none', endpoint: 'local provider', protocol: 'openai_responses', localProvider: 'ollama', core: true },
  { id: 'codex-vl.lmstudio', client: 'codex-vl', provider: 'lmstudio', label: 'LM Studio', auth: 'none', endpoint: 'local provider', protocol: 'openai_responses', localProvider: 'lmstudio', core: true },
  { id: 'codex-vl.custom', client: 'codex-vl', provider: 'custom', label: 'Custom Responses endpoint', auth: 'dynamic', protocol: 'openai_responses', protocols: ['openai_responses'], custom: true, core: true },

  // Codex (upstream OpenAI, Responses).
  { id: 'codex.native', client: 'codex', provider: 'native', label: 'OpenAI / ChatGPT account', auth: 'login', endpoint: 'OpenAI account', protocol: 'openai_responses', default: true, core: true },
  { id: 'codex.openai-api', client: 'codex', provider: 'openai-api', label: 'OpenAI API', auth: 'OPENAI_API_KEY', endpoint: 'https://api.openai.com/v1', protocol: 'openai_responses', core: true },
  { id: 'codex.ollama-cloud', client: 'codex', provider: 'ollama-cloud', label: 'Ollama Cloud', auth: 'OLLAMA_API_KEY', endpoint: 'https://ollama.com/v1', protocol: 'openai_responses', model: 'deepseek-v4.1-flash', models: OLLAMA_CLOUD_MODELS, legacySecrets: true, core: true },
  { id: 'codex.ollama', client: 'codex', provider: 'ollama', label: 'Ollama local', auth: 'none', endpoint: 'local provider', protocol: 'openai_responses', localProvider: 'ollama', core: true },
  { id: 'codex.lmstudio', client: 'codex', provider: 'lmstudio', label: 'LM Studio', auth: 'none', endpoint: 'local provider', protocol: 'openai_responses', localProvider: 'lmstudio', core: true },
  { id: 'codex.custom', client: 'codex', provider: 'custom', label: 'Custom Responses endpoint', auth: 'dynamic', protocol: 'openai_responses', protocols: ['openai_responses'], custom: true, core: true },

  // Grok Build (xai-org/grok-build): Rust TUI, auth delegata al login del CLI
  // (browser/API key/device-code). NexusCrew NON legge ne' copia credenziali:
  // auth 'login', nessun env provider, nessun token su argv. Come Agy/Kimi non
  // e' un default seed: backfill platform-aware (builtin.js) su Linux/macOS
  // non-Termux; su Termux resta fuori finche' non c'e' uno smoke sul device
  // (il binario aarch64 ufficiale e' statico, promettente ma non provato).
  // Nessun remote-control NexusCrew (rc assente), come agy/kimi. permission
  // default 'standard'; unsafe -> --always-approve (flag reale di `grok`).
  { id: 'grok.native', client: 'grok', provider: 'native', label: 'Grok account (CLI login)', auth: 'login', protocol: 'grok_native', core: true },

  // VL/Vivling (repository `vl`): runtime TUI locale. Auth propria del runtime
  // in OGNI variante (config.toml / VL_API_KEY): NexusCrew non legge ne' copia
  // credenziali (auth 'none') — la chiave, dove serve, sale per NOME via
  // EnvPassthrough, mai come valore, mai su argv. vl.native e' «usa la tua
  // configurazione»: NESSUNA env provider/base_url, perche' i default interni del
  // runtime sono gia' openai-compat + localhost:11434 e le VL_* ambientali
  // sovrascrivono il config.toml (comporle qui cancellerebbe default_profile in
  // silenzio). Le varianti remote compongono SEMPRE la coppia: la' la variante
  // e' la scelta. Il modello scelto nella UI viaggia via VL_MODEL, il prompt di
  // cella via VL_SYSTEM_APPEND_FILE (gate 0.3.1); `vl --profile` esiste ma resta
  // dell'operatore. Backfill idempotente pattern Kimi (NESSUN platform gate);
  // standard-only in ogni variante. Non e' un default seed; nessun remote-control.
  { id: 'vl.native', client: 'vl', provider: 'native', label: 'VL', auth: 'none', protocol: 'vl_native', core: true },
  // Destinazione unica e sensata: l'API Anthropic vera. La chiave sale per nome:
  // chi non ha VL_API_KEY in nessuna credential source vede la cella rifiutarsi
  // col motivo che la nomina, non partire muta. (Il runtime rifiuta da solo anche
  // i subscription token, fail-closed sul backend nativo.)
  { id: 'vl.anthropic', client: 'vl', provider: 'anthropic', label: 'Anthropic', auth: 'none', endpoint: 'https://api.anthropic.com', protocol: 'vl_native', vlProvider: 'anthropic', envPassthrough: ['VL_API_KEY'], core: true },
  // Endpoint dichiarato dall'operatore. I protocolli sono ESATTAMENTE i tre
  // provider che il runtime parla (anthropic | anthropic-bearer | openai-compat,
  // vivling config/mod.rs): una voce che porti a un dialetto inesistente e'
  // peggio che non averla. Per anthropic-bearer l'endpoint e' obbligatorio per
  // costruzione (baseUrl del custom): un default spedirebbe un bearer token
  // all'API vera di Anthropic. La chiave resta opt-in per nome (envPassthrough):
  // un custom verso Ollama remoto senza auth non dichiara nulla.
  { id: 'vl.custom', client: 'vl', provider: 'custom', label: 'Custom endpoint', auth: 'dynamic', protocol: 'openai-compat', protocols: ['anthropic', 'anthropic-bearer', 'openai-compat'], custom: true, core: true },

  // Pi usa i suoi provider ID reali direttamente. I provider OAuth non
  // richiedono env key.
  { id: 'pi.native', client: 'pi', provider: 'native', label: 'Pi configured default', auth: 'login', protocol: 'pi_native', default: true, core: true },
  { id: 'pi.alibaba-token-plan', client: 'pi', provider: 'alibaba-token-plan', label: 'Alibaba Token Plan Personal', auth: 'ALIBABA_CODE_API_KEY', endpoint: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1', protocol: 'openai-completions', model: 'qwen3.8-max', models: ALIBABA_TOKEN_PLAN_MODELS, strictModels: true, piProvider: 'alibaba-token-plan', piExtension: { baseUrl: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1', models: ALIBABA_PI_MODELS }, delegatePiAuth: false, core: true, notice: 'alibaba-token-plan' },
  { id: 'pi.zai', client: 'pi', provider: 'zai', label: 'Z.AI', auth: 'ZAI_API_KEY', protocol: 'pi_native', piProvider: 'zai', core: true },
  // Su Pi la wire e' Chat Completions, la piu' ampia delle tre: e' l'unico
  // percorso verso Kimi, DeepSeek Pro, MiMo e Hy3, che da Claude e Codex-VL
  // oggi non sono raggiungibili. Il contextWindow dei modelli non e' misurato:
  // l'estensione generata usa il default conservativo finche' non esiste lo
  // snapshot models.dev.
  //
  // `delegatePiAuth: false` come per alibaba-token-plan, e per la stessa
  // ragione: la delega vale per i provider che Pi conosce nativamente e
  // risolve dal proprio store di login. OpenCode Go non e' fra quelli — esiste
  // solo come estensione generata il cui apiKey e' `$OPENCODE_API_KEY`, che
  // senza NexusCrew non e' valorizzato. Delegando, la cella risulterebbe
  // configurata senza chiave e fallirebbe al primo uso.
  { id: 'pi.opencode-go', client: 'pi', provider: 'opencode-go', label: 'OpenCode Go', auth: 'OPENCODE_API_KEY', endpoint: OPENCODE_GO_API_BASE, protocol: 'openai-completions', model: 'deepseek-v4-flash', models: OPENCODE_GO_CHAT_MODELS, strictModels: true, piProvider: 'opencode-go', piExtension: { baseUrl: OPENCODE_GO_API_BASE, models: OPENCODE_GO_PI_MODELS }, delegatePiAuth: false, core: true },
  { id: 'pi.anthropic', client: 'pi', provider: 'anthropic', label: 'Anthropic', auth: 'ANTHROPIC_API_KEY', protocol: 'pi_native', piProvider: 'anthropic', core: true },
  { id: 'pi.openai', client: 'pi', provider: 'openai', label: 'OpenAI API', auth: 'OPENAI_API_KEY', protocol: 'pi_native', piProvider: 'openai', core: true },
  { id: 'pi.openai-codex', client: 'pi', provider: 'openai-codex', label: 'OpenAI Codex OAuth', auth: 'login', protocol: 'pi_native', piProvider: 'openai-codex', core: true },
  { id: 'pi.google', client: 'pi', provider: 'google', label: 'Google Gemini', auth: 'GEMINI_API_KEY', protocol: 'pi_native', piProvider: 'google', core: true },
  { id: 'pi.openrouter', client: 'pi', provider: 'openrouter', label: 'OpenRouter', auth: 'OPENROUTER_API_KEY', protocol: 'pi_native', piProvider: 'openrouter', core: true },
  { id: 'pi.github-copilot', client: 'pi', provider: 'github-copilot', label: 'GitHub Copilot', auth: 'login', protocol: 'pi_native', piProvider: 'github-copilot', core: true },
  { id: 'pi.deepseek', client: 'pi', provider: 'deepseek', label: 'DeepSeek', auth: 'DEEPSEEK_API_KEY', protocol: 'pi_native', piProvider: 'deepseek', core: true },
  // Provider Pi NON core: restano fuori dal catalogo UI (publicCatalog filtra
  // core/default/custom), in attesa di una decisione di progetto. Vengono risolti solo da
  // configurazione esistente via profileFor. Etichette senza prefisso "Pi · ".
  { id: 'pi.fireworks', client: 'pi', provider: 'fireworks', label: 'Fireworks AI', auth: 'FIREWORKS_API_KEY', protocol: 'pi_native', piProvider: 'fireworks' },
  { id: 'pi.huggingface', client: 'pi', provider: 'huggingface', label: 'Hugging Face', auth: 'HF_TOKEN', protocol: 'pi_native', piProvider: 'huggingface' },
  { id: 'pi.minimax', client: 'pi', provider: 'minimax', label: 'MiniMax', auth: 'MINIMAX_API_KEY', protocol: 'pi_native', piProvider: 'minimax' },
  { id: 'pi.kimi-coding', client: 'pi', provider: 'kimi-coding', label: 'Kimi For Coding', auth: 'KIMI_API_KEY', protocol: 'pi_native', piProvider: 'kimi-coding' },
  { id: 'pi.mistral', client: 'pi', provider: 'mistral', label: 'Mistral', auth: 'MISTRAL_API_KEY', protocol: 'pi_native', piProvider: 'mistral' },
  { id: 'pi.together', client: 'pi', provider: 'together', label: 'Together AI', auth: 'TOGETHER_API_KEY', protocol: 'pi_native', piProvider: 'together' },
  { id: 'pi.ollama', client: 'pi', provider: 'ollama', label: 'Ollama local', auth: 'none', protocol: 'openai-completions', piProvider: 'ollama', requiresModel: true, core: true, piExtension: { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'ollama' } },
  { id: 'pi.custom', client: 'pi', provider: 'custom', label: 'Custom provider', auth: 'dynamic', protocol: 'openai-responses', protocols: ['openai-responses', 'anthropic-messages', 'openai-completions', 'google-generative-ai'], custom: true, core: true },

  // Qwen Code (CLI ufficiale): UNICO profilo, nativo, autenticazione propria
  // del CLI (login dell'account dell'operatore). NexusCrew non legge, copia o
  // modifica lo store OAuth: auth 'login', nessuna env provider, nessun token
  // su argv, nessuna discovery HTTP. MCP resta nella configurazione utente o
  // di progetto di Qwen (mcpManaged false): nessun --mcp-config composto da
  // qui. Permessi: --approval-mode SEMPRE esplicito (standard=default,
  // unsafe=yolo; --yolo mai aggiunto: il CLI rifiuta la combinazione).
  // Versione minima qualificata 0.27.2 (probe --version/--help con cache).
  { id: 'qwen.native', client: 'qwen', provider: 'native', label: 'Qwen Code account', auth: 'login', protocol: 'qwen_native', default: true, core: true, notice: 'qwen-native' },

  // OpenCode (client nativo, 0.9.75): TUI headless-friendly con gateway proprio
  // («provider» integrato `opencode`) e login locale (`opencode auth login`).
  // MISURATO su opencode 1.18.33 (zero credenziali salvate):
  // i modelli *-free del gateway rispondono ANONYMOUS, quindi la cella parte
  // anche prima del login; il set completo arriva con l'account. Per questo
  // auth e' 'login' (delegato, mai chiavi gestite da NexusCrew) e NON c'e'
  // l'array `models`: l'elenco dei modelli del gateway ruota lato opencode e
  // un elenco statico qui marcirebbe in silenzio; il modello resta libero
  // (niente strictModels) e la forma e' `<model>` (prefisso gateway aggiunto
  // dal launcher) oppure `provider/model` esplicito per chi sa cosa chiede.
  // I provider A CHIAVE del catalogo (zai, ollama-cloud, openrouter...) NON
  // entrano in questo client oggi: opencode.jsonc accetta `apiKey` SOLO come
  // stringa letterale (il riferimento {env:...} e' rifiutato, misurato), e
  // scrivere una chiave su disco viola la regola del repo (mai segreti nei
  // file generati). Residuo dichiarato nel referto di lavorazione.
  { id: 'opencode.native', client: 'opencode', provider: 'native', label: 'OpenCode account (gateway + local login)', auth: 'login', protocol: 'opencode_native', core: true, notice: 'opencode-native' },

  // Agy: client gestito primario (Linux/macOS non-Termux). Auth delegata al
  // login locale del client (nessuno store letto/copiato). Nessun remote-control
  // NexusCrew; permission default 'standard' (unsafe aggiunge --dangerously-skip-
  // permissions, allineato agli altri client). NON e' un default seed (non va nel
  // fleet.json fresco su piattaforme non supportate): viene aggiunto solo da un
  // backfill platform-aware (builtin.js) su Linux/macOS non-Termux. Qui figura
  // (core) per la UI; describeManaged lo dichiara non configurato altrove.
  // Termux/Windows restano fuori dal primary: l'utente usa agy via shell.local.
  { id: 'agy.native', client: 'agy', provider: 'native', label: 'Agy', auth: 'login', protocol: 'agy_native', core: true },

  // Kimi Code CLI nativo (@moonshot-ai/kimi-code): client gestito con auth
  // delegata al login del CLI (device-code flow, provider in config.toml).
  // NexusCrew non legge ne' copia credenziali: nessun env provider, nessun
  // token su argv. Distinto dal provider claude.kimi-code (adattatore Claude
  // Code sull'endpoint Kimi), che resta il percorso K3 gestito via ANTHROPIC_*.
  // Non e' un default seed: backfill idempotente in builtin.js, come Agy ma
  // senza platform gate (il CLI gira ovunque giri Node; su Termux il resolver
  // applica gia' il workaround shebang needsExplicitNode).
  { id: 'kimi.native', client: 'kimi', provider: 'native', label: 'Kimi account (CLI login)', auth: 'login', protocol: 'kimi_native', core: true, notice: 'kimi-native' },

  // Device-local shell. Resta l'ultimo client (anche fra i default): il seed la
  // preseleziona come engine di fallback, mai come primaria, e cosi' non sposta
  // l'engine preselezionato per una cella appena creata (claude.native primo).
  { id: 'shell.local', client: 'shell', provider: 'local', label: 'Shell', auth: 'none', protocol: 'shell', default: true, core: true },

  // --- Sezione legacy --------------------------------------------------------
  // Compatibilita' sola lettura/launch per configurazioni 0.8.0: mai nel catalogo
  // UI (publicCatalog filtra `legacy`). Risolti solo da profileFor/normalizeManagedSpec.
  { id: 'claude.zai-a', client: 'claude', provider: 'zai', credentialProfile: 'a', label: 'Z.AI legacy profile', auth: 'ZAI_API_KEY_A', endpoint: 'https://api.z.ai/api/anthropic', protocol: 'anthropic_messages', model: ZAI_CLAUDE_DEFAULT_MODEL, models: ZAI_CLAUDE_MODELS, legacySecrets: true, legacyProvider: 'zai-a', legacy: true },
  { id: 'claude.zai-p', client: 'claude', provider: 'zai', credentialProfile: 'p', label: 'Z.AI legacy profile', auth: 'ZAI_API_KEY_P', endpoint: 'https://api.z.ai/api/anthropic', protocol: 'anthropic_messages', model: ZAI_CLAUDE_DEFAULT_MODEL, models: ZAI_CLAUDE_MODELS, legacySecrets: true, legacyProvider: 'zai-p', legacy: true },
]);

function profileFor(client, provider, credentialProfile) {
  return CATALOG.find((p) => p.client === client && p.provider === provider
    && (p.credentialProfile || '') === (credentialProfile || '')) || null;
}

// Validazione unica dell'allowlist envPassthrough (nomi, mai valori): la
// usano sia la dichiarazione dell'operatore sia il default portato dal profilo
// del catalogo, cosi' i due percorsi non possono divergere sui vincoli.
function sanitizeEnvPassthrough(list) {
  if (!Array.isArray(list) || !list.length || list.length > MAX_ENV_PASSTHROUGH) return null;
  const seen = new Set();
  const names = [];
  for (const raw of list) {
    if (typeof raw !== 'string') return null;
    const name = raw.trim();
    if (!ENV_KEY_RE.test(name) || seen.has(name)) return null;
    seen.add(name);
    names.push(name);
  }
  return names;
}

function normalizeManagedSpec(value, { extraModels = null, engineId = null, onIssue = null } = {}) {
  // Un rifiuto senza causa produce «validazione fallita» generica e
  // l'operatore cerca a vuoto. Se il chiamante passa `onIssue`, i rifiuti
  // NOMINATI riportano campo, valore e regola prima di tornare null; senza
  // sink il comportamento resta identico (null, nessun messaggio).
  const issue = (field, valueIssue, rule) => {
    if (typeof onIssue === 'function') onIssue({ field, value: valueIssue, rule });
    return null;
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  // Rifiuto ESPLICITO dei campi qwen ritirati, prima della generica
  // validazione delle chiavi ignote: qualunque presenza propria (anche vuota
  // o null) e' non supportata, e il motivo nomina campo e regola cosi' chi
  // corregge una definizione sperimentale sa cosa togliere. Senza questo il
  // campo cadrebbe nel rifiuto anonimo delle chiavi ignote. La presenza si
  // misura con hasOwnProperty, NON col valore: una proprieta' propria con
  // valore undefined (anche non enumerabile, invisibile a Object.keys e al
  // confronto col valore) resta una dichiarazione del campo e va rifiutata.
  const qwenRitirati = QWEN_RETIRED_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(value, k));
  if (qwenRitirati.length) {
    return issue(qwenRitirati.join(','), `${value.client || '?'}.${value.provider || '?'}`, 'qwen fields removed in 0.9.83 (Qwen 0.x only): remove them from the definition; the client qualifies only stable 0.x releases (>= 0.27.2) found on PATH, without an explicit selector');
  }
  if (Object.keys(value).some((k) => !MANAGED_KEYS.has(k))) return null;
  if (!CLIENT_LABELS[value.client]) return null;
  let provider = value.provider;
  let credentialProfile = value.credentialProfile || '';
  // 0.8.0 compatibility: zai-a/zai-p were encoded as providers.
  if (value.client === 'claude' && (provider === 'zai-a' || provider === 'zai-p')) {
    credentialProfile = provider.slice(-1);
    provider = 'zai';
  }
  if (typeof provider !== 'string') return null;
  const profile = profileFor(value.client, provider, credentialProfile);
  if (!profile) return null;
  const requested = value.model === undefined ? (profile.model || '') : value.model;
  if (typeof requested !== 'string' || requested.length > 128 || /[\x00-\x1f\x7f]/.test(requested)) return null;
  // L'alias si applica PRIMA del gate: un nome legacy deve passare, e deve
  // passare diventando il nome nuovo.
  const model = opaqueVlSelector(value.client, provider, value.vlProfile) ? requested : canonicalModel(requested);
  if (value.client === 'shell' && model) return null;
  if (profile.requiresModel && !model) return null;
  // Il catalogo del codice e' l'elenco dei modelli NOTI, non il muro di cio' che
  // esiste: un fornitore pubblica quando vuole, e senza questa via usare un
  // modello nuovo richiederebbe una release di NexusCrew.
  //
  // Un id dichiarato nella configurazione passa perche' e' stato DICHIARATO per
  // quel profilo, non perche' il controllo e' stato tolto: un id mai visto
  // resta rifiutato, ed e' cio' che impedisce di far partire una cella con un
  // modello inesistente e scoprirlo dal fallimento.
  if (profile.strictModels && !(profile.models || []).includes(model)
    && !declaredFor(extraModels, profile.id, model, engineId)) return issue('model', model, 'modello non dichiarato: non e\' nel catalogo del profilo e non risulta nell\'array "models" della definizione');
  const permissionPolicy = value.permissionPolicy === undefined ? (profile.client === 'claude' ? 'unsafe' : 'standard') : value.permissionPolicy;
  if (permissionPolicy !== 'standard' && permissionPolicy !== 'unsafe') return null;
  // vl e' standard-only: il CLI Vivling non ha flag di approvazione, quindi
  // 'unsafe' non ha controparte argv e va rifiutato (fail-closed), come pi/shell.
  if ((value.client === 'pi' || value.client === 'shell' || value.client === 'vl') && permissionPolicy !== 'standard') return null;
  const credentialSourcePolicy = value.credentialSourcePolicy === undefined ? 'auto' : value.credentialSourcePolicy;
  if (!CREDENTIAL_SOURCES.includes(credentialSourcePolicy)) return null;
  const out = { client: profile.client, provider: profile.provider, model, permissionPolicy };
  // 'auto' is the default and stays ABSENT from the normalized spec, so a legacy
  // fleet.json (no credentialSourcePolicy) migrates truly no-op: no added field,
  // no change in resolution. Explicit environment|nexuscrew-store are recorded.
  if (credentialSourcePolicy !== 'auto') out.credentialSourcePolicy = credentialSourcePolicy;
  if (profile.credentialProfile) out.credentialProfile = profile.credentialProfile;
  if (profile.credentialEnv) {
    const envKey = typeof value.envKey === 'string' && value.envKey.trim()
      ? value.envKey.trim()
      : profile.defaultEnvKey;
    if (!ENV_KEY_RE.test(envKey || '')) return issue('envKey', envKey, `consentito ${ENV_KEY_RE}`);
    out.envKey = envKey;
  }
  if (profile.custom) {
    const displayName = typeof value.displayName === 'string' ? value.displayName.trim() : '';
    const baseUrl = typeof value.baseUrl === 'string' ? value.baseUrl.trim() : '';
    const envKey = typeof value.envKey === 'string' ? value.envKey.trim() : '';
    const protocol = value.protocol || profile.protocol;
    const providerId = typeof value.providerId === 'string' && value.providerId ? value.providerId : 'nexuscrew-custom';
    if (!displayName || displayName.length > 64 || /[\x00-\x1f\x7f]/.test(displayName)) return null;
    if (!validBaseUrl(baseUrl)) return null;
    // vl: la chiave NON viaggia come envKey copiata dallo store (pattern degli
    // Altri client) ma per NOME via envPassthrough — un custom vl verso un
    // endpoint senza auth (Ollama remoto) non dichiara nessuna chiave, quindi
    // envKey vuota e' legittima solo per vl. Se dichiarata, resta un nome valido.
    if (profile.client === 'vl' ? (envKey !== '' && !ENV_KEY_RE.test(envKey)) : !ENV_KEY_RE.test(envKey)) return issue('envKey', envKey, `consentito ${ENV_KEY_RE} (obbligatorio; vuoto ammesso solo per il client vl)`);
    if (!PROVIDER_ID_RE.test(providerId)) return issue('providerId', providerId, `consentito ${PROVIDER_ID_RE}`);
    if (!model || !(profile.protocols || [profile.protocol]).includes(protocol)) return issue('protocol', protocol, `protocollo non supportato dal profilo (ammessi: ${(profile.protocols || [profile.protocol]).join(', ')})`);
    Object.assign(out, { displayName, baseUrl, ...(envKey ? { envKey } : {}), protocol, providerId });
  }
  // Qwen: nessun campo dedicato. I due selettori della preview 1.0 sono
  // ritirati e rifiutati in testa (QWEN_RETIRED_KEYS); il client qualifica
  // solo il `qwen` 0.x trovato sul PATH.
  // VL-only fields. Anything declared for another client is a configuration
  // error, not a silent no-op: an engine that carries `effort` under a claude
  // profile would look configured while doing nothing.
  const vlFields = VL_KEYS.filter((k) => value[k] !== undefined);
  if (vlFields.length && value.client !== 'vl') {
    return issue(vlFields.join(','), value.client, 'campi vl* / effort ammessi solo sul client vl');
  }
  if (value.client === 'vl') {
    // vlBinary/vlConfigFile: absolute paths on the EXECUTOR node, no control
    // bytes, sane length. Spaces are legal and tested (argv is separated, no
    // shell interpolation anywhere in the launch path). Existence, regular
    // file and executability are verified at LAUNCH time (node-local), not
    // here: normalize also runs on read-only views of a remote node.
    for (const field of ['vlBinary', 'vlConfigFile']) {
      if (value[field] === undefined) continue;
      const v = value[field];
      if (typeof v !== 'string' || !path.isAbsolute(v) || v.length > 4096 || /[\x00-\x1f\x7f]/.test(v)) {
        return issue(field, v, 'percorso assoluto atteso (nessun byte di controllo, max 4096 caratteri)');
      }
      out[field] = v;
    }
    // vlProfile: a single `-p` token. Profile MODE means the catalog decides
    // provider/base: on any other variant (vl.anthropic composes VL_PROVIDER,
    // vl.custom carries its own protocol/baseUrl) the two choices would fight
    // and one of them would run silently inactive — so the combination is
    // rejected here, explicitly, instead of being resolved by precedence.
    if (value.vlProfile !== undefined) {
      const p = value.vlProfile;
      if (typeof p !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(p)) {
        return issue('vlProfile', p, 'nome profilo: un token [A-Za-z0-9][A-Za-z0-9._-]{0,63}');
      }
      if (profile.provider !== 'native') {
        return issue('vlProfile', p, `incompatibile con la variante ${profile.id}: la variante compone gia' provider/base — profilo e variante si escludono`);
      }
      out.vlProfile = p;
    }
    // effort: only among the levels DECLARED for the effective model. A model
    // without a declared effortLevels descriptor admits NO effort (fail-closed:
    // the runtime rejects unknown levels, and inventing a default would send
    // the cell up with a request its profile never made).
    if (value.effort !== undefined) {
      const effort = value.effort;
      if (typeof effort !== 'string' || !/^[a-z0-9][a-z0-9-]{0,15}$/.test(effort)) {
        return issue('effort', effort, 'livello effort: token [a-z0-9][a-z0-9-]{0,15}');
      }
      const descriptor = declaredModelsFor(extraModels, profile.id, engineId)
        .find((m) => m && m.id === model && Array.isArray(m.effortLevels));
      if (!descriptor || !descriptor.effortLevels.includes(effort)) {
        return issue('effort', effort, 'livello non dichiarato per il modello (serve un modello con effortLevels che lo contenga)');
      }
      out.effort = effort;
    }
  }
  // EnvPassthrough e' un'allowlist di NOMI di variabili d'ambiente che il
  // child deve ricevere, risolti a runtime dalle credentialSources (dopo i rami
  // provider in resolveManagedEngine). E' opt-in e per nome: MAI un passthrough
  // in blocco dell'ambiente, solo i nomi elencati — ciascuno un nome env valido.
  // E il mezzo con cui una cella vl (auth 'none', ramo senza env provider) riceve
  // le variabili che il suo runtime legge: il nome non e' fisso nel codice vl
  // (vivling/src/main.rs), quindi lo dichiara l'operatore che conosce la sua config.
  if (value.envPassthrough !== undefined) {
    const names = sanitizeEnvPassthrough(value.envPassthrough);
    if (!names) return null;
    out.envPassthrough = names;
  } else if (Array.isArray(profile.envPassthrough) && profile.envPassthrough.length) {
    // Il profilo puo' portare NOMI di default (es. vl.anthropic dichiara
    // VL_API_KEY): la dichiarazione dell'operatore vince, e il default passa
    // per la stessa validazione — una voce di catalogo malformata si rifiuta
    // da sola invece di partire con nomi spurii.
    const names = sanitizeEnvPassthrough(profile.envPassthrough);
    if (!names) return null;
    out.envPassthrough = names;
  }
  // Client vl: i nomi VL_* delle scelte engine non passano dal passthrough.
  // Si rifiuta QUI, alla validazione, perche' e' l'unico punto in cui la
  // dichiarazione dell'operatore e' ancora separata dalla composizione: a
  // valle il valore di passthrough vincerebbe in silenzio sulla scelta
  // esplicita (il loop gira dopo il ramo vl).
  if (out.client === 'vl' && out.envPassthrough && out.envPassthrough.length) {
    const owned = out.envPassthrough.filter((n) => VL_OWNED_ENV.has(n));
    if (owned.length) {
      return issue('envPassthrough', owned.join(','), `per il client vl le variabili ${[...VL_OWNED_ENV].join('/')} esprimono scelte dell'engine (variante, profilo, modello, effort): dichiara il campo engine, non il nome env`);
    }
    // Il trio XDG e' l'identita' per cella nel runtime vl: lo compone
    // NexusCrew, uno per cella, e un valore dichiarato in passthrough
    // vincerebbe in silenzio (il loop gira dopo il ramo vl) riunendo due
    // celle sulla stessa directory di stato.
    const cellDirs = out.envPassthrough.filter((n) => VL_CELL_DIR_ENV.has(n));
    if (cellDirs.length) {
      return issue('envPassthrough', cellDirs.join(','), `per il client vl le variabili ${[...VL_CELL_DIR_ENV].join('/')} sono l'identita' per cella (stato, dati, config): NexusCrew le compone per cella, non si dichiarano in passthrough`);
    }
  }
  return out;
}

function defaultDefinitions() {
  return {
    schemaVersion: 1,
    // Il seed segue CLIENT_ORDER: una flotta nuova nasce gia' nell'ordine che
    // il payload mostra (ordinaEngine), senza dover contare sull'ordine con
    // cui le voci default sono scritte nel CATALOG.
    engines: ordinaEngine(CATALOG.filter((p) => p.default).map((p) => ({
      id: p.id, label: CLIENT_LABELS[p.client], rc: !!p.rc,
      managed: { client: p.client, provider: p.provider, model: p.model || '', permissionPolicy: p.client === 'claude' ? 'unsafe' : 'standard' },
    }))),
    cells: [],
  };
}

function defaultShellEngine() {
  const profile = CATALOG.find((entry) => entry.id === 'shell.local');
  return {
    id: profile.id,
    label: CLIENT_LABELS.shell,
    rc: false,
    managed: { client: 'shell', provider: 'local', model: '', permissionPolicy: 'standard' },
  };
}

// Engine Agy per il backfill platform-aware (builtin.js): standard di default,
// auth delegata al login locale, niente remote-control. Non e' un default seed.
function defaultAgyEngine() {
  const profile = CATALOG.find((entry) => entry.id === 'agy.native');
  return {
    id: profile.id,
    label: CLIENT_LABELS.agy,
    rc: false,
    managed: { client: 'agy', provider: 'native', model: '', permissionPolicy: 'standard' },
  };
}

// Engine qwen.native per il backfill (builtin.js): standard di default, auth
// delegata al login di Qwen Code, modello libero.
function defaultQwenEngine() {
  const profile = CATALOG.find((entry) => entry.id === 'qwen.native');
  return {
    id: profile.id,
    label: CLIENT_LABELS.qwen,
    rc: false,
    managed: { client: 'qwen', provider: 'native', model: '', permissionPolicy: 'standard' },
  };
}

// Engine Kimi Code CLI per il backfill (builtin.js): standard di default, auth
// delegata al login nativo del CLI, niente remote-control. Non e' un default seed.
function defaultKimiEngine() {
  const profile = CATALOG.find((entry) => entry.id === 'kimi.native');
  return {
    id: profile.id,
    label: CLIENT_LABELS.kimi,
    rc: false,
    managed: { client: 'kimi', provider: 'native', model: '', permissionPolicy: 'standard' },
  };
}

// Engine Grok Build per il backfill platform-aware (builtin.js): standard di
// default, auth delegata al login locale del CLI, niente remote-control. Non e'
// un default seed (come Agy).
function defaultGrokEngine() {
  const profile = CATALOG.find((entry) => entry.id === 'grok.native');
  return {
    id: profile.id,
    label: CLIENT_LABELS.grok,
    rc: false,
    managed: { client: 'grok', provider: 'native', model: '', permissionPolicy: 'standard' },
  };
}

// Engine VL/Vivling per il backfill (builtin.js, pattern Kimi senza platform
// gate): runtime locale standard-only, auth propria del runtime, niente
// remote-control. Non e' un default seed.
function defaultVlEngine() {
  const profile = CATALOG.find((entry) => entry.id === 'vl.native');
  return {
    id: profile.id,
    label: CLIENT_LABELS.vl,
    rc: false,
    managed: { client: 'vl', provider: 'native', model: '', permissionPolicy: 'standard' },
  };
}

function parseAssignments(raw) {
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1);
    // This is a data parser, not a shell. Reject syntax that would have a
    // different meaning if sourced instead of treating it as a credential.
    if (/\$\(|`|\x00|\r|\n|\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)/.test(v)) continue;
    out[m[1]] = v;
  }
  return out;
}

function insideRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function safeAllowedRoots(roots = []) {
  const out = [];
  for (const root of roots) {
    try {
      const st = fs.lstatSync(root);
      if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o022)) continue;
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) continue;
      out.push(fs.realpathSync(root));
    } catch (_) {}
  }
  return out;
}

// `out.blocked` (accumulatore opzionale) raccoglie i file CHE ESISTONO ma non si
// sono potuti leggere/verificare (EACCES/ELOOP/ENOTDIR/EIO...). I rifiuti
// deliberati (symlink fuori roots, mode/uid/size non validi) restano `return {}`
// espliciti — sono legittimi "questo file non e' una credenziale valida" — e NON
// finiscono nei blocked. ENOENT nel catch e' "il file non c'e'" (legittimo, niente
// valore); solo gli altri code sono "non ho potuto guardare", e vanno distinti dal
// "missing" che il caller altrimenti riporterebbe per una credenziale presente ma
// illeggibile. Il verdetto (niente valori estratti -> {}) e' invariato; il
// discriminante e' CHI ha fallito, non che ci sia stata un'eccezione.
// --- cache dei file di chiavi (patch upstream verificata) --------------------
// credentialSources() viene risolta a ogni tick e rilegge+riparsa gli stessi
// file (ai.env, secure/.env, providers.env, providers.zsh): misurate ~78
// letture/s su questo nodo. I CONTROLLI DI SICUREZZA (symlink, permessi, uid,
// size) restano eseguiti a ogni chiamata: la cache copre solo
// readFileSync+parseAssignments ed e' chiavata sull'identita' esatta del file
// (dev/ino/size/mtime/ctime/mode/uid), quindi qualunque scrittura, replace o
// chmod la invalida da se'. Stesso pattern del resto del file: nessun valore
// entra nei log, solo la mappa restituita al chiamante.
const envFileCache = new Map();
// Tetto di vita di una voce: l'identita' al millisecondo non distingue una
// riscrittura nello STESSO millisecondo con la stessa size, e senza tetto la
// voce sopravvivrebbe finche' il file non cambia identita' di nuovo — una
// chiave ruotata resterebbe invisibile per un tempo illimitato. Un secondo
// basta al dedup del burst (le letture di un tick sono fra loro vicinissime)
// e limita lo stantio al peggio a un secondo.
const ENV_FILE_CACHE_MAX_AGE_MS = 1000;

function envFileCacheKey(st) {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.mode}:${st.uid}`;
}

function readEnvFileCached(target, st) {
  const key = envFileCacheKey(st);
  const hit = envFileCache.get(key);
  if (hit && Date.now() - hit.at <= ENV_FILE_CACHE_MAX_AGE_MS) return hit.values;
  const values = parseAssignments(fs.readFileSync(target, 'utf8'));
  if (envFileCache.size > 32) envFileCache.clear();
  envFileCache.set(key, { values, at: Date.now() });
  return values;
}

function parseEnvFile(file, opts = {}, out) {
  const blocked = Array.isArray(out && out.blocked) ? out.blocked : null;
  try {
    const lst = fs.lstatSync(file);
    let target = file;
    if (lst.isSymbolicLink()) {
      const roots = safeAllowedRoots(opts.allowSymlinkRoots);
      if (!roots.length) return {};
      target = fs.realpathSync(file);
      if (!roots.some((root) => insideRoot(root, target))) return {};
    }
    const st = fs.lstatSync(target);
    if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o077) || st.size > 256 * 1024) return {};
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return {};
    const values = readEnvFileCached(target, st);
    // Provenienza richiesta dal chiamante (vedi parseProviderKeyFiles). Si
    // registra per CHIAVE, con l'impronta e non il valore, e solo per i file che
    // il chiamante ha dichiarato di voler tracciare: gli altri restano com'e-
    // rano.
    if (out && out.provenance instanceof Map) {
      const mtime = Math.floor(st.mtimeMs);
      const source = opts.provenanceSource || 'file';
      for (const [key, value] of Object.entries(values)) {
        const list = out.provenance.get(key) || [];
        list.push({ source, path: file, mtime, hash8: hash8Of(value) });
        out.provenance.set(key, list);
      }
    }
    return values;
  } catch (e) {
    if (blocked && e.code !== 'ENOENT') blocked.push({ path: file, code: e.code || e.constructor.name });
    return {};
  }
}

function parseProviderShellFile(file, out) {
  const blocked = Array.isArray(out && out.blocked) ? out.blocked : null;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o022) || st.size > 256 * 1024) return {};
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return {};
    const values = readEnvFileCached(file, st);
    // Stessa registrazione della provenienza dei file di chiavi: la shell sta
    // PIU' IN ALTO nella precedenza, quindi una providers.zsh stantia produce
    // lo stesso guasto dei file — a parti invertite — e va vista allo stesso
    // modo. Il valore non entra qui: solo la sua impronta.
    if (out && out.provenance instanceof Map) {
      const mtime = Math.floor(st.mtimeMs);
      for (const [key, value] of Object.entries(values)) {
        const list = out.provenance.get(key) || [];
        list.push({ source: 'providers-shell', path: file, mtime, hash8: hash8Of(value) });
        out.provenance.set(key, list);
      }
    }
    return values;
  } catch (e) {
    if (blocked && e.code !== 'ENOENT') blocked.push({ path: file, code: e.code || e.constructor.name });
    return {};
  }
}

function binaryCandidates(client, home) {
  const prefix = process.env.PREFIX || '';
  const bin = client;
  // grok-build installa in ~/.grok/bin (path non standard): cercato prima dei
  // soliti PATH, poi fallback sui path generici (es. symlink in ~/.local/bin).
  const extra = client === 'grok' ? [path.join(home, '.grok', 'bin', bin)] : [];
  return [...new Set([
    ...extra,
    path.join(home, '.local', 'bin', bin), path.join(path.dirname(process.execPath), bin),
    `/usr/local/bin/${bin}`, `/opt/homebrew/bin/${bin}`,
    prefix && path.join(prefix, 'bin', bin),
  ].filter(Boolean))];
}

// `out.blocked` (accumulatore opzionale) raccoglie i candidati CHE ESISTONO come
// nome nel PATH ma che non si sono potuti VERIFICARE (EACCES/ELOOP/ENOTDIR...),
// non i candidati assenti (ENOENT = legittimo "prossimo"). Il verdetto del caller
// non cambia: findBinary torna comunque null se nessun candidato e' confermato
// (non possiamo dichiararlo "trovato"); ma chi costruisce il messaggio
// (describeManaged) puo' ora distinguere "client non trovato" da "non ho potuto
// verificare un candidato" — il discriminante e' CHI ha fallito, non che ci sia
// stata un'eccezione. Stesso principio gia' applicato in checkTermuxExec.
function findBinary(client, home, out) {
  const blocked = Array.isArray(out && out.blocked) ? out.blocked : null;
  for (const candidate of binaryCandidates(client, home)) {
    try {
      const real = fs.realpathSync(candidate); const st = fs.lstatSync(real);
      if (!st.isFile() || !(st.mode & 0o100) || (st.mode & 0o002)) continue;
      if (typeof process.getuid === 'function' && st.uid !== process.getuid() && st.uid !== 0) continue;
      return real;
    } catch (e) {
      // ENOENT = il candidato non esiste (legittimo "prossimo"); qualsiasi altro
      // code (EACCES/ELOOP/ENOTDIR/EIO...) = "esiste ma non ho potuto guardarlo",
      // e va distinto dal "non trovato" finale, non collassato in "prossimo".
      if (blocked && e.code !== 'ENOENT') blocked.push({ path: candidate, code: e.code || e.constructor.name });
    }
  }
  return null;
}

// Qualificazione del binario qwen prima di dichiarare il lancio disponibile.
// Si sondano SOLO --version e --help in ISOLAMENTO: directory scratch 0700
// nuova per ogni probe con QWEN_HOME e QWEN_CONFIG_DIR puntati lì, cwd scratch
// e ambiente minimo (PATH soltanto): il probe non deve né leggere né sporcare
// lo store operativo dell'operatore, PRIMA ancora di sapere la famiglia del
// binario. Nessun ripiego su un probe non isolato. Timeout 3 s per comando,
// stdout/stderr limitati a 128 KiB per stream; overflow, errore, segnale o
// exit non zero rifiutano. La versione si legge dal SOLO stdout del comando
// dedicato (lo stderr porta l'avviso con la versione di Node, che non è una
// versione Qwen). I flag si verificano sui BLOCCHI Options dell'help: i nomi
// interi delle opzioni sono le righe di opzione, non le parole nelle
// descrizioni, e i valori di policy devono stare nel blocco dell'opzione
// pertinente. Cache per identità filesystem del binario (dev, ino, size,
// mtime) con revisione dello schema: nessuna cache sul solo path quando stat
// fallisce. Seam iniettabili (qwenVersionProbe/qwenHelpProbe) per i test.
const QWEN_MIN_VERSION = { major: 0, minor: 27, patch: 2 };
const QWEN_PROBE_TIMEOUT_MS = 3000;
const QWEN_PROBE_MAX_BYTES = 128 * 1024;
// Revisione della chiave cache v3: contratto «solo Qwen 0.x». I positivi
// scritti dalla v2 (che qualificavano anche la famiglia 1.x con dialetto e
// radice preview) non sono riusabili: la chiave cambia e ogni verdetto viene
// ricalcolato sotto il classificatore nuovo.
const QWEN_PROBE_CACHE_REV = 'v3';
// Tetto della cache dei probe per cfg: si butta il verdetto più vecchio, la
// cache resta limitata come chiede il disegno (niente crescita infinita).
const QWEN_PROBE_CACHE_MAX = 64;

// Tabella qualificante del dialetto. 0.9.83 = solo Qwen 0.x: l'UNICA
// famiglia supportata e' legacy-0, release 0.x STABILI dalla 0.27.2 in poi
// (prerelease 0.x comprese). OGNI 1.x — preview e stabili — e' rifiutata dal
// classificatore insieme a 1.1+, major 2+ e beta/rc: la generazione 1.0
// (dialetto native-1, --permission-mode, --config-dir, radice preview) e'
// uscita dal prodotto; la linea resta in backup su Forge per il lavoro
// successivo.
const QWEN_DIALECTS = Object.freeze({
  'legacy-0': {
    min: QWEN_MIN_VERSION,
    requiredOptions: ['--approval-mode', '--model', '--append-system-prompt', '--prompt-interactive'],
    policyOption: '--approval-mode',
    policyValues: { standard: 'default', unsafe: 'yolo' },
    documentedValues: ['default', 'yolo'],
  },
});

// Semver dallo stdout: righe con prefisso ammesso 'qwen'/'Qwen Code'/'v'.
// I campi numerici nascono da regex di sole cifre (mai Number(x)||0); il
// prerelease resta stringa e decide la qualifica.
// Versione dallo stdout del comando dedicato: UNA riga riconoscibile, non
// «la prima che torna» — due righe valide sono un output ambiguo e rifiutano.
// La grammatica e' semver stretta: niente zeri in testa (00.027.002 non e'
// un numero semver), prerelease di identificatori separati da punto, build
// metadata opzionale, e numeri che restano interi sicuri (niente
// arrotondamenti/overflow). Prefissi noti ammessi: qwen/Qwen Code e v.
function qwenParseSemver(stdout) {
  const valide = [];
  for (const riga of String(stdout || '').split('\n')) {
    const t = riga.trim();
    if (!t) continue;
    const m = t.match(/^(?:qwen(?:\s+code)?\s+)?v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/i);
    if (m) {
      // Identificatori prerelease NUMERICI senza zeri in testa (semver):
      // 'preview.01' non e' una versione valida; 'preview.0' resta valida.
      // Il build metadata ammette qualunque identificatore NON vuoto, zeri
      // compresi ('+abc.01' resta valido): e' la regex a esigere identificatori
      // non vuoti e senza punti pendenti ('+..' e '+abc..def' non matchano).
      const preCrudo = typeof m[4] === 'string' && m[4].length ? m[4] : '';
      const preInvalida = preCrudo.length > 0
        && preCrudo.split('.').some((id) => /^\d+$/.test(id) && id.length > 1 && id[0] === '0');
      if (preInvalida) continue; // riga non riconoscibile come versione valida
      valide.push({
        major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]),
        pre: preCrudo,
      });
    }
  }
  if (valide.length !== 1) return null;
  const v = valide[0];
  if (!Number.isSafeInteger(v.major) || !Number.isSafeInteger(v.minor) || !Number.isSafeInteger(v.patch)) return null;
  return v;
}

function qwenSemverAtLeast(v, min) {
  if (v.major !== min.major) return v.major > min.major;
  if (v.minor !== min.minor) return v.minor > min.minor;
  return v.patch >= min.patch;
}

function qwenClassify(v) {
  if (v.major === 0) {
    if (v.pre) return { ok: false, reason: `qwen ${v.major}.${v.minor}.${v.patch}-${v.pre}: prerelease 0.x non qualificata` };
    if (!qwenSemverAtLeast(v, QWEN_MIN_VERSION)) {
      return { ok: false, reason: `qwen ${v.major}.${v.minor}.${v.patch} < 0.27.2: versione minima richiesta 0.27.2` };
    }
    return { ok: true, dialect: 'legacy-0', version: v };
  }
  // 0.9.83, taglio «solo Qwen 0.x»: OGNI 1.x (preview e stabili), 1.1+ e
  // major 2+ e' rifiutata. Nessuna eccezione per help che espongano i flag
  // della 0.x: la famiglia si decide dalla versione, prima dei flag.
  return { ok: false, reason: `qwen ${v.major}.${v.minor}.${v.patch}${v.pre ? `-${v.pre}` : ''}: 1.x family not supported in 0.9.83 (stable 0.x releases >= 0.27.2 only)` };
}

// Nomi INTERI delle opzioni dai blocchi Options dell'help: una riga di
// opzione (spazi + short/long flag) apre un blocco; le righe successive che
// non iniziano con '-' sono descrizioni continuate e appartengono a quel
// blocco. Una frase come «removed --approval-mode» non documenta l'opzione.
// I CONFINI sono quelli effettivi dell'help: una riga di header di sezione
// (parole e ':', niente flag) apre Options o chiude qualunque altra sezione
// (Commands, Examples, Arguments, Environment...). Senza un blocco Options
// dichiarato non ci sono opzioni documentate: flag citati altrove (esempi,
// prosa) non qualificano nulla.
function qwenParseHelpOptions(help) {
  const blocchi = new Map();
  const righe = String(help || '').split('\n');
  let inOptions = false;
  let corrente = null;
  for (const riga of righe) {
    const t = riga.trim();
    if (/^[A-Za-z][A-Za-z &/-]{0,40}:$/.test(t)) {
      inOptions = /^options\b/i.test(t);
      corrente = null;
      continue;
    }
    if (!inOptions) continue;
    const m = riga.match(/^\s+(?:(-[A-Za-z0-9]),\s+)?(--[A-Za-z0-9][A-Za-z0-9-]*)/);
    if (m) {
      corrente = m[2];
      if (!blocchi.has(corrente)) blocchi.set(corrente, '');
      blocchi.set(corrente, `${blocchi.get(corrente)} ${t}`);
    } else if (corrente && t) {
      blocchi.set(corrente, `${blocchi.get(corrente)} ${t}`);
    }
  }
  return blocchi;
}

// Esecuzione ISOLATA del probe: scratch 0700, QWEN_HOME/QWEN_CONFIG_DIR lì,
// cwd scratch, ambiente minimo senza credenziali né radici ereditate.
// L'ambiente e' costruito da zero col SOLO PATH: HOME/USER/LANG non passano
// (misurato sufficiente sui due CLI qualificati); se un CLI futuro li
// esigesse, il probe fallirebbe e il verdetto sara' rifiuto. Fail-closed:
// mai un probe non isolato come ripiego.
function qwenIsolatedEnv(scratch, cfg) {
  const env = { PATH: (cfg && cfg.env && cfg.env.PATH) || process.env.PATH || '/usr/local/bin:/usr/bin:/bin' };
  env.QWEN_HOME = scratch;
  env.QWEN_CONFIG_DIR = scratch;
  return env;
}

function qwenProbeRun(binary, argv, cfg) {
  const { spawnSync } = require('node:child_process');
  const osMod = require('node:os');
  const scratch = fs.mkdtempSync(path.join(osMod.tmpdir(), 'qwenprobe-'));
  try {
    const r = spawnSync(binary, argv, {
      encoding: 'utf8',
      timeout: QWEN_PROBE_TIMEOUT_MS,
      maxBuffer: QWEN_PROBE_MAX_BYTES,
      cwd: scratch,
      env: qwenIsolatedEnv(scratch, cfg),
    });
    if (r.error || r.status !== 0) return null;
    const stdout = r.stdout || '';
    const stderr = r.stderr || '';
    if (stdout.length > QWEN_PROBE_MAX_BYTES || stderr.length > QWEN_PROBE_MAX_BYTES) return null;
    return { stdout, stderr };
  } catch (_) {
    return null;
  } finally {
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch (_) { /* solo il proprio albero */ }
  }
}

function qwenProbeOutput(binary, cfg) {
  const probe = cfg && typeof cfg.qwenVersionProbe === 'function' ? cfg.qwenVersionProbe : null;
  if (probe) {
    const out = probe(binary);
    return out === null || out === undefined ? null : out;
  }
  return qwenProbeRun(binary, ['--version'], cfg);
}

function qwenHelpOutput(binary, cfg) {
  const probe = cfg && typeof cfg.qwenHelpProbe === 'function' ? cfg.qwenHelpProbe : null;
  if (probe) {
    const out = probe(binary);
    return out === null || out === undefined ? '' : String(out);
  }
  const r = qwenProbeRun(binary, ['--help'], cfg);
  return r ? `${r.stdout || ''}${r.stderr || ''}` : '';
}

function qwenFileIdentity(binary) {
  try {
    const st = fs.statSync(binary);
    return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
  } catch (_) { return null; }
}

function qwenVersionGate(binary, cfg, { force = false } = {}) {
  if (!binary) return { ok: false, reason: 'binario qwen non trovato' };
  if (!cfg || typeof cfg !== 'object') cfg = {};
  if (!cfg._qwenProbeCache) cfg._qwenProbeCache = new Map();
  // Chiave per identità filesystem COMPLETA (dev, ino, size, mtime) con
  // revisione dello schema. Se stat fallisce NON si usa né si scrive alcuna
  // cache: un verdetto riusato sul solo path può qualificare un file diverso.
  const identity = qwenFileIdentity(binary);
  let key = null;
  if (identity) {
    // La chiave porta la forma CANONICA del binario: se realpath non e'
    // verificabile NON si costruisce una chiave sul path dichiarato — una
    // chiave simile attesterebbe l'identita' di un file su un percorso che
    // non abbiamo potuto risolvere, e il verdetto (anche riusato dalla cache)
    // varrebbe per un file che non sappiamo qual e'. Rifiuto immediato,
    // senza probe e senza scrittura di cache: la ritentativa spetta SOLO al
    // cambiamento osservato con identita' leggibile, non a una lettura fallita.
    let real = null;
    let realErr = null;
    try { real = fs.realpathSync(binary); } catch (e) { realErr = e; }
    if (real === null) {
      const code = realErr && realErr.code ? realErr.code : 'errore';
      return { ok: false, reason: `qwen binary canonicalization unverifiable (${code}) on ${binary}: refused without a positive or cache` };
    }
    key = `${QWEN_PROBE_CACHE_REV}|${real}|${identity.dev}|${identity.ino}|${identity.size}|${identity.mtimeMs}`;
    if (!force && cfg._qwenProbeCache.has(key)) return cfg._qwenProbeCache.get(key);
  }
  // Al massimo DUE probe per invocazione: se il file cambia DURANTE il probe
  // l'output non descrive più il file, si ripete UNA volta; se cambia ancora
  // il verdetto è negativo (file non stabile, mai qualificare A ed eseguire B).
  let verdict = null;
  for (let giro = 0; giro < 2; giro += 1) {
    const pre = qwenFileIdentity(binary);
    const out = qwenProbeOutput(binary, cfg);
    if (!out) {
      verdict = { ok: false, reason: `versione di qwen non determinabile (${binary} --version non risponde o oltre i limiti)` };
      break;
    }
    const stdout = typeof out === 'string' ? out : (out.stdout || '');
    const parsed = qwenParseSemver(stdout);
    const dopo = qwenFileIdentity(binary);
    if (!parsed) {
      verdict = { ok: false, reason: `versione di qwen non riconosciuta da "${stdout.trim().slice(0, 40)}"` };
      break;
    }
    // L'identita' e'
    // un punto OBBLIGATORIO prima/dopo il probe di versione. Una stat illeggibile
    // (EACCES/EIO/...) NON e' un'assenza neutra: senza identita' attestata non si
    // emette alcun positivo e non si scrive cache — un rifiuto immediato, senza
    // la ritentativa (che spetta solo al cambiamento osservato con identita'
    // leggibile). Il fallback su un'identita' precedente e' esattamente il
    // difetto: il positivo deve descrivere il file che esiste ADESSO.
    if (!pre || !dopo) {
      verdict = { ok: false, reason: `qwen binary identity unverifiable during the probe (${binary}): refused without a positive or cache` };
      break;
    }
    if (pre && dopo && (pre.dev !== dopo.dev || pre.ino !== dopo.ino || pre.size !== dopo.size || pre.mtimeMs !== dopo.mtimeMs)) {
      if (giro === 0) continue; // cambiato sotto il probe: UNA ritentativa
      verdict = { ok: false, reason: 'qwen binary changed during the probe: not stable, refused' };
      break;
    }
    const cls = qwenClassify(parsed);
    if (!cls.ok) {
      verdict = { ok: false, reason: cls.reason };
      break;
    }
    const dial = QWEN_DIALECTS[cls.dialect];
    const help = qwenHelpOutput(binary, cfg);
    const blocchi = qwenParseHelpOptions(help);
    const mancanti = dial.requiredOptions.filter((f) => !blocchi.has(f));
    if (mancanti.length) {
      verdict = { ok: false, reason: `qwen ${cls.dialect} is missing the required flags (${mancanti.join(', ')})` };
      break;
    }
    const blocco = blocchi.get(dial.policyOption) || '';
    // Valori di policy come TOKEN INTERI del blocco: 'default_disabled'
    // non documenta 'default', 'not_yolo' non documenta 'yolo'. Le
    // parole del blocco si spezzano sui non alfanumerici/underscore.
    const token = new Set(blocco.split(/[^0-9A-Za-z_]+/).filter(Boolean));
    const nonDocumentati = dial.documentedValues.filter((v) => !token.has(v));
    if (nonDocumentati.length) {
      verdict = { ok: false, reason: `qwen ${cls.dialect}: ${dial.policyOption} does not document ${nonDocumentati.join(', ')} in its own block` };
      break;
    }
    // Prima di emettere un POSITIVO l'identita' si rilegge DOPO
    // l'help: il ciclo versione+help deve descrivere il file che esiste ADESSO,
    // non quello di prima dell'help. Una stat post-help illeggibile rifiuta
    // subito (nessun positivo con l'identita' di prima, nessuna cache): il
    // ripiego su `dopo || pre` e' il difetto controprovato. Con identita'
    // leggibile, cambia rispetto a `dopo`: UNA ritentativa bounded, poi
    // rifiuto; il positivo e la cache attestano l'identita' post-help.
    const postHelp = qwenFileIdentity(binary);
    if (!postHelp) {
      verdict = { ok: false, reason: `qwen binary identity unverifiable after the help (${binary}): refused without a positive or cache` };
      break;
    }
    if (postHelp.dev !== dopo.dev || postHelp.ino !== dopo.ino || postHelp.size !== dopo.size || postHelp.mtimeMs !== dopo.mtimeMs) {
      if (giro === 0) continue; // cambiato sotto il ciclo di probe: UNA ritentativa
      verdict = { ok: false, reason: 'qwen binary changed during the probe: not stable, refused' };
      break;
    }
    verdict = { ok: true, version: `${parsed.major}.${parsed.minor}.${parsed.patch}${parsed.pre ? `-${parsed.pre}` : ''}`, dialect: cls.dialect, identity: postHelp };
    break;
  }
  if (!verdict) verdict = { ok: false, reason: 'versione di qwen non determinabile' };
  if (key) {
    // Il positivo si memorizza sotto la chiave dell'identità che lo ha
    // prodotto: se la ritentativa ha qualificato un file diverso da quello
    // della chiave iniziale, la chiave segue il file qualificato. Se la forma
    // canonica del file qualificato NON e' verificabile, il positivo non si
    // pubblica e non si scrive alcuna cache: una chiave costruita sul path
    // dichiarato attesterebbe l'identità di un file su un percorso non
    // risolto — lo stesso difetto del fallback iniziale, sull'ultimo gradino.
    let keyFinale = key;
    if (verdict.ok && verdict.identity && identity
      && (verdict.identity.dev !== identity.dev || verdict.identity.ino !== identity.ino || verdict.identity.size !== identity.size || verdict.identity.mtimeMs !== identity.mtimeMs)) {
      let realFinale = null;
      let realErr = null;
      try { realFinale = fs.realpathSync(binary); } catch (e) { realErr = e; }
      if (realFinale === null) {
        const code = realErr && realErr.code ? realErr.code : 'errore';
        return { ok: false, reason: `qwen binary canonicalization unverifiable after requalification (${code}) on ${binary}: refused without a positive or cache` };
      }
      keyFinale = `${QWEN_PROBE_CACHE_REV}|${realFinale}|${verdict.identity.dev}|${verdict.identity.ino}|${verdict.identity.size}|${verdict.identity.mtimeMs}`;
    }
    cfg._qwenProbeCache.set(keyFinale, verdict);
    // Cache LIMITATA: oltre il tetto si butta il verdetto inserito prima
    // (ordine di inserimento della Map), non si cresce senza fine.
    while (cfg._qwenProbeCache.size > QWEN_PROBE_CACHE_MAX) {
      cfg._qwenProbeCache.delete(cfg._qwenProbeCache.keys().next().value);
    }
  }
  return verdict;
}

// Il binario qualificato deve essere ANCORA quello al momento di comporre il
// lancio: al massimo UNA riconfigurazione dopo un cambiamento osservato, poi
// rifiuto. La riqualifica avviene UNA sola volta: alla seconda osservazione
// di cambiamento si rifiuta, senza un terzo probe. Non pretende un exec
// atomico contro un attore dello stesso UID.
function qwenStillQualified(binary, verdict, cfg) {
  let corrente = verdict;
  for (let tentativo = 0; tentativo < 2; tentativo += 1) {
    const id = qwenFileIdentity(binary);
    const atteso = corrente && corrente.identity;
    if (id && atteso && id.dev === atteso.dev && id.ino === atteso.ino
      && id.size === atteso.size && id.mtimeMs === atteso.mtimeMs) {
      return { ok: true, verdict: corrente };
    }
    if (tentativo > 0) {
      return { ok: false, reason: 'qwen binary changed between qualification and launch: reconfiguration not stable, launch refused' };
    }
    const rifatto = qwenVersionGate(binary, cfg, { force: true });
    if (!rifatto.ok) return { ok: false, reason: rifatto.reason };
    corrente = rifatto;
  }
  return { ok: false, reason: 'qwen binary changed between qualification and launch: reconfiguration not stable, launch refused' };
}

// Resolve a device-local interactive shell without persisting a path in
// fleet.json. Candidates are ordered and fail closed. Symlinks are resolved
// first, then the existing command trust policy is applied to the real file.
function resolveInteractiveShell(cfg = {}, out) {
  const env = cfg.env || process.env;
  const platform = cfg.platform || process.platform;
  const termux = termuxRuntimePaths(env, { platform, home: cfg.home });
  const candidates = [];
  if (typeof env.SHELL === 'string' && path.isAbsolute(env.SHELL)) candidates.push(env.SHELL);
  if (termux?.prefix) {
    candidates.push(path.join(termux.prefix, 'bin', 'bash'));
    candidates.push(path.join(termux.prefix, 'bin', 'sh'));
  }
  candidates.push('/bin/bash', '/bin/sh');
  const validate = cfg.validateCommandTrust
    || ((command) => require('./definitions.js').validateCommandTrust(command));
  const blocked = Array.isArray(out && out.blocked) ? out.blocked : null;
  for (const candidate of [...new Set(candidates)]) {
    try {
      const real = fs.realpathSync(candidate);
      if (validate(real).ok) return real;
    } catch (e) {
      // ENOENT = il candidato non esiste (legittimo "prossimo"); altro code
      // (EACCES/ELOOP/ENOTDIR...) = "non ho potuto verificare", da distinguere
      // dal "nessuna shell" finale. validate() che torna ok:false NON e' un
      // throw: e' un rifiuto legittimo (candidato presente ma non fidato), resta
      // "prossimo" senza finire nei blocked — il discriminante e' CHI ha fallito.
      if (blocked && e.code !== 'ENOENT') blocked.push({ path: candidate, code: e.code || e.constructor.name });
    }
  }
  return null;
}

function shellLoginArgs(command) {
  return ['bash', 'zsh', 'sh', 'dash'].includes(path.basename(String(command || ''))) ? ['-l'] : [];
}

// Un command configurato deve vedere lo stesso ambiente della shell interattiva
// che l'utente ottiene lasciando vuoto il campo. Con `-lc`, zsh non carica
// `.zshrc`: alias e PATH user-locali (per esempio ~/.local/bin) spariscono e il
// command esce 127 pur essendo disponibile nel terminale normale. I quattro
// shell POSIX-like supportati vengono quindi avviati login+interactive+command;
// shell custom conservano il contratto storico -lc.
function shellConfiguredCommandArgs(command, raw) {
  return ['bash', 'zsh', 'sh', 'dash'].includes(path.basename(String(command || '')))
    ? ['-lic', raw] : ['-lc', raw];
}

// Termux reports process.platform === 'android' and deliberately has no
// /usr/bin/env.  npm CLI shims commonly resolve to a JavaScript file with
// `#!/usr/bin/env node`; direct tmux exec then fails in the kernel before the
// client starts.  Detect only that explicit Node shebang and invoke it through
// the already-running trusted Node executable.  Native and shell binaries keep
// their original direct-exec path.
//
// Detection uses both process.platform AND the runtime Termux layout (PREFIX /
// files/home) so that a Node build that reports `linux` while actually running
// under Termux (proot / custom build) still gets the shebang workaround. The
// optional `env` argument lets tests inject a synthetic environment; the public
// two-argument call form is unchanged.
function needsExplicitNode(binary, platform = process.platform, env = process.env) {
  const termux = platform === 'android' || termuxRuntimePaths(env, { platform }) !== null;
  if (!termux) return false;
  try {
    const fd = fs.openSync(binary, 'r');
    try {
      const buffer = Buffer.alloc(160);
      const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const first = buffer.subarray(0, length).toString('utf8').split(/\r?\n/, 1)[0];
      return /^#!\s*\/usr\/bin\/env(?:\s+-S)?\s+node(?:\s|$)/.test(first);
    } finally { fs.closeSync(fd); }
  } catch (_) { return false; }
}

function secretsPath(cfg, home) {
  return cfg.providerSecretsPath || process.env.NEXUSCREW_PROVIDER_SECRETS || path.join(home, '.nexuscrew', 'providers.env');
}

function shellProvidersPath(cfg, home) {
  return cfg.providerShellPath || process.env.NEXUSCREW_PROVIDER_SHELL
    || path.join(home, '.config', 'ai-shell', 'providers.zsh');
}

// L'impronta di un valore, MAI il valore. Serve a dire «due sorgenti hanno
// questa variabile e il contenuto e' DIVERSO» senza dire cosa contiene: e' la
// sola forma che rende visibile un conflitto restando sicura da mostrare, da
// scrivere in un log e da mettere in una risposta API. Il valore entra in
// questa funzione e non ne esce: qui si calcola, si prende l'impronta e si
// scarta. Chi aggiungera' campi a questa struttura non aggiunga il valore.
function hash8Of(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 8);
}

// I conflitti del SOLO gruppo dei file di chiavi: per ogni variabile definita in
// piu' di un file, l'ultimo vince (e' la precedenza dichiarata) ma se il
// contenuto differisce l'operatore deve saperlo. Due file con la STESSA impronta
// non sono un conflitto: e' la stessa chiave in due posti.
function findCredentialConflicts(provenance) {
  const conflicts = [];
  if (!(provenance instanceof Map)) return conflicts;
  for (const [envKey, list] of provenance) {
    if (!Array.isArray(list) || list.length < 2) continue;
    const winner = list[list.length - 1];
    const others = list.slice(0, -1).filter((e) => e && e.hash8 !== winner.hash8);
    if (others.length) conflicts.push({ envKey, winner, others });
  }
  return conflicts;
}

function providerKeyPaths(cfg, home) {
  const paths = [
    cfg.providerKeysPath || process.env.NEXUSCREW_PROVIDER_KEYS
      || path.join(home, '.config', 'keys', 'ai.env'),
    cfg.providerSecurePath || process.env.NEXUSCREW_PROVIDER_SECURE
      || path.join(home, '.config', 'secure', '.env'),
  ];
  return [...new Set(paths.filter((file) => typeof file === 'string' && file))];
}

function parseProviderKeyFiles(cfg, home, out) {
  const values = {};
  // Match providers.zsh ordering: a later secure file may intentionally
  // override the canonical ai.env value. Files remain data-only and must be
  // private regular files owned by the NexusCrew user.
  const files = providerKeyPaths(cfg, home);
  const roots = [...new Set(files.map((file) => path.dirname(path.resolve(file))))];
  // La provenienza si traccia QUI, e solo per questi file: e' l'unico punto che
  // li vede in ordine e che sa quale ha fornito ogni chiave. L'etichetta segue
  // l'ORDINE: l'ultimo file e' il file di override, e con un solo path
  // configurato non c'e' nessun override da nominare.
  for (let i = 0; i < files.length; i += 1) {
    const source = files.length > 1 && i === files.length - 1 ? 'secure-file' : 'keys-file';
    Object.assign(values, parseEnvFile(files[i], { allowSymlinkRoots: roots, provenanceSource: source }, out));
  }
  return values;
}

// `trackLegacy`: il file legacy viene letto sempre, ma e' una FONTE solo per i
// profili con legacySecrets. Tracciarne l'illeggibilita' anche per gli altri
// produce un messaggio che manda l'operatore a sistemare un permesso
// irrilevante — «non verificabile» su un file che per quella chiave non conta
// nulla, mentre la chiave e' davvero assente. Il tracciamento segue la fonte,
// non la lettura.
function credentialSources(cfg, home, out, { trackLegacy = true } = {}) {
  let local = {};
  try { local = readCredentialStore(cfg, home); } catch (_) { /* unsafe/corrupt store is ignored, never trusted */ }
  // UNA sola mappa di provenienza, riempita NELL'ORDINE DI PRECEDENZA: prima i
  // file di chiavi (il piu' debole, poi l'override), poi la shell, che li
  // scavalca. L'ultimo che ha scritto una variabile e' chi vince davvero, ed e'
  // quello che il conflitto deve nominare. Il `blocked` del chiamante resta
  // condiviso: l'illeggibilita' continua a essere tracciata come prima.
  const provenance = new Map();
  const bag = { blocked: out && Array.isArray(out.blocked) ? out.blocked : null, provenance };
  const keys = parseProviderKeyFiles(cfg, home, bag);
  const shell = parseProviderShellFile(shellProvidersPath(cfg, home), bag);
  const conflicts = findCredentialConflicts(provenance);
  if (out) { out.provenance = provenance; out.conflicts = conflicts; }
  return {
    runtime: cfg.env || process.env,
    local,
    shell,
    keys,
    legacy: parseEnvFile(secretsPath(cfg, home), {}, trackLegacy ? out : undefined),
    // Ordine REALE dei file di chiavi: l'ultimo vince. Serve a dire DA QUALE
    // file viene la chiave vincente, non solo da quale gruppo.
    keyPaths: providerKeyPaths(cfg, home),
    provenance,
    conflicts,
  };
}

function credential(profile, spec, cfg, home, out) {
  if (profile.auth === 'login' || profile.auth === 'none') return { envKey: profile.auth, value: '', source: profile.auth };
  const envKey = profile.auth === 'dynamic' ? spec.envKey : profile.auth;
  const policy = spec && CREDENTIAL_SOURCES.includes(spec.credentialSourcePolicy) ? spec.credentialSourcePolicy : 'auto';
  const sources = credentialSources(cfg, home, out, { trackLegacy: !!profile.legacySecrets });
  // The fixed shell file is already the user's environment source. Values are
  // consumed only in memory and passed to the selected child; never persisted
  // in fleet.json, service files, API responses or logs.
  if (policy === 'environment') {
    if (sources.runtime[envKey]) return { envKey, value: sources.runtime[envKey], source: 'environment' };
    return { envKey, value: '', source: 'missing' };
  }
  if (policy === 'nexuscrew-store') {
    if (sources.local[envKey]) return { envKey, value: sources.local[envKey], source: 'nexuscrew-store' };
    return { envKey, value: '', source: 'missing' };
  }
  // auto: legacy resolution order (runtime -> store -> shell -> keys -> legacy).
  if (sources.runtime[envKey]) return { envKey, value: sources.runtime[envKey], source: 'environment' };
  if (sources.local[envKey]) return { envKey, value: sources.local[envKey], source: 'local' };
  if (sources.shell[envKey]) {
    // Il file della shell: prima condivideva l'etichetta con i file di chiavi e
    // col legacy, quindi non si poteva sapere da dove venisse la chiave. E'
    // un FILE anche lui, quindi porta la sua provenienza come gli altri.
    const trailShell = sources.provenance && sources.provenance.get(envKey);
    const winShell = Array.isArray(trailShell) ? trailShell.find((e) => e.source === 'providers-shell') : null;
    return {
      envKey, value: sources.shell[envKey], source: 'providers-shell',
      ...(winShell ? { path: winShell.path, mtime: winShell.mtime, hash8: winShell.hash8 } : {}),
    };
  }
  if (sources.keys[envKey]) {
    // Quale DEI DUE file ha fornito la chiave: l'ultimo dell'ordine vince, e se
    // e' il file di override la provenienza lo dice. Con l'impronta e l'mtime,
    // mai col valore.
    const trail = sources.provenance && sources.provenance.get(envKey);
    const win = Array.isArray(trail) && trail.length ? trail[trail.length - 1] : null;
    const paths = Array.isArray(sources.keyPaths) ? sources.keyPaths : [];
    const secure = !!(win && paths.length > 1 && win.path === paths[paths.length - 1]);
    return {
      envKey, value: sources.keys[envKey],
      source: secure ? 'secure-file' : 'keys-file',
      ...(win ? { path: win.path, mtime: win.mtime, hash8: win.hash8 } : {}),
    };
  }
  if (profile.legacySecrets && sources.legacy[envKey]) {
    return { envKey, value: sources.legacy[envKey], source: 'legacy' };
  }
  // auto: nessuna fonte ha la chiave. Se un file credenziale esiste ma non si
  // e' potuto leggere (EACCES/ELOOP...), non possiamo dichiarare la chiave
  // "missing" (che implica "mettila su questo device"): e' "unreadable", non
  // verificata. Il verdetto (niente valore -> authConfigured false) e' invariato;
  // il messaggio di describeManaged lo distingue. environment/nexuscrew-store
  // sopra restano 'missing': le loro fonti (runtime env / local store) non
  // passano per i file parseEnvFile/parseProviderShellFile che tracciamo qui.
  const unreadable = out && Array.isArray(out.blocked) && out.blocked.length;
  return { envKey, value: '', source: unreadable ? 'unreadable' : 'missing' };
}

// The profile's "owned" env set. When the credential source is the local store,
// the child environment must not inherit any of these from the runtime: the
// entire set is enumerated and neutralized (unset), never just envKey. For
// Anthropic-compatible (claude.*) clients the set is the ANTHROPIC_* triple;
// every other client keeps the single profile envKey.
function credentialEnvNeutralizeSet(profile) {
  if (!profile) return [];
  if (profile.client === 'claude') return ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'];
  const auth = profile.auth;
  const envKey = auth && auth !== 'dynamic' && auth !== 'login' && auth !== 'none'
    ? auth : (profile.defaultEnvKey || '');
  return envKey ? [envKey] : [];
}

// Apply nexuscrew-store neutralization to a composed child env: keys of the
// profile set that carry no NexusCrew-injected value are UNSET (deleted), never
// left as an empty string. 'auto'/'environment' are unchanged (legacy behavior).
function applyStoreNeutralization(env, spec, profile) {
  if (!env || !spec || spec.credentialSourcePolicy !== 'nexuscrew-store') return env;
  for (const k of credentialEnvNeutralizeSet(profile)) {
    if (env[k] === undefined || env[k] === '') delete env[k];
  }
  return env;
}

let ollamaCache = { at: 0, models: [] };
// Shared model-discovery instance: per-engine HTTP collectors + disk cache.
// The engine's key is resolved HERE (credentialSources/credential, the same
// path the launcher uses) and handed to the module in memory only.
const sharedModelDiscovery = createModelDiscovery();
// Map a managed profile (+ normalized spec) to its model-discovery plan:
// collector kind, endpoint base URL and the engine's own credential. This is
// the per-engine wiring point for the discovery lots: same endpoint and same
// key the launcher would use, never a parallel configuration. Returns null
// when the profile has no HTTP listing to interrogate (login/native/local
// runtimes without an HTTP endpoint, or a custom base URL that is not set).
// `engineId` is the DECLARED engine id and becomes the cache key: two custom
// engines of the same client resolve to one shared profile, and keying their
// model cache by profile id would hand the second engine the first one's
// listing without ever interrogating its endpoint. Without a declared id
// (catalog engines) the profile id IS the engine id.
function engineModelDiscoveryPlan(profile, spec, cfg, home, engineId) {
  if (!profile) return null;
  const httpUrl = (value) => (typeof value === 'string' && /^https?:\/\//i.test(value) ? value : '');
  // Endpoint precedence follows the launcher: the normalized spec, the
  // generated provider extension, then the profile's own endpoint. A native
  // provider has no explicit endpoint here, and is never pointed at another
  // client's profile.
  const specBase = httpUrl(spec && spec.baseUrl);
  const extensionBase = httpUrl(profile.piExtension && profile.piExtension.baseUrl);
  const profileBase = httpUrl(profile.endpoint);
  // The wire name may come hyphenated (`openai-completions`, the Pi form) or
  // underscored (the normalized form). It is the same transport.
  const rawWire = spec && typeof spec.protocol === 'string' && spec.protocol
    ? spec.protocol : (typeof profile.protocol === 'string' ? profile.protocol : '');
  const wire = rawWire.replace(/-/g, '_');
  let collector = null;
  let baseUrl = '';
  if (profile.provider === 'ollama' || profile.provider === 'ollama-cloud') {
    // Ollama speaks its own listing API, whatever wire a client uses for chat.
    collector = 'ollama';
    baseUrl = specBase || extensionBase || profileBase || 'http://127.0.0.1:11434';
  } else if (profile.provider === 'lmstudio') {
    collector = 'lmstudio';
    baseUrl = specBase || extensionBase || 'http://127.0.0.1:1234';
  } else if (wire === 'anthropic_messages') {
    collector = 'anthropic';
    baseUrl = specBase || extensionBase || profileBase;
  } else if (wire === 'openai_responses' || wire === 'openai_completions') {
    collector = 'openai-compat';
    baseUrl = specBase || extensionBase || profileBase;
  } else {
    // `pi_native`, login flows and any other client-owned wire: no explicit
    // listing contract, so no collector. An explicit endpoint alone is not
    // proof of a listing API.
    return null;
  }
  if (!baseUrl) return null;
  return { engine: engineId || profile.id, collector, baseUrl, ...modelListingCredential(profile, spec, cfg, home) };
}

// Credential resolution for a model listing, from the same path the launcher
// uses (the caller never re-reads the credential sources): none / configured /
// missing / unavailable, plus the env NAME when one exists and the editor
// already shows it. A file that exists but cannot be read is "unavailable",
// not "missing" — the same distinction describeManaged makes for launching.
// The value, its provenance paths/hashes and any exception text stay here:
// the value is handed to a collector in memory and nothing else leaves. An
// engine with no listing still gets the STATE: the diagnosis refers to the
// listing only, never to the client's own login.
function modelListingCredential(profile, spec, cfg, home) {
  const out = { credentialState: 'unavailable' };
  try {
    const cred = credential(profile, spec || {}, cfg, home, { blocked: [] });
    out.credentialState = !cred ? 'unavailable'
      : cred.value ? 'configured'
        : cred.source === 'unreadable' ? 'unavailable'
          : cred.source === 'missing' ? 'missing'
            : 'none';
    if (cred && cred.value) out.apiKey = cred.value;
    const envKey = cred && typeof cred.envKey === 'string' ? cred.envKey : '';
    // 'login'/'none' resolve to a pseudo key name: never invent one for them.
    if (out.credentialState !== 'none' && ENV_KEY_RE.test(envKey || '')) out.envKey = envKey;
  } catch (_) {
    // Resolution itself failed: the key is not known to be missing — it is
    // unavailable, and an anonymous rejection will say exactly that.
    out.credentialState = 'unavailable';
  }
  return out;
}
async function discoverOllamaModels(opts = {}) {
  const now = Date.now(); const ttl = opts.ttlMs === undefined ? 30000 : opts.ttlMs;
  if (!opts.noCache && ollamaCache.models.length && now - ollamaCache.at < ttl) return [...ollamaCache.models];
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return [...OLLAMA_CLOUD_MODELS];
  try {
    const home = opts.home || require('node:os').homedir();
    const sources = credentialSources(opts, home);
    const apiKey = opts.apiKey || sources.runtime.OLLAMA_API_KEY
      || sources.local.OLLAMA_API_KEY || sources.shell.OLLAMA_API_KEY || sources.keys.OLLAMA_API_KEY
      || sources.legacy.OLLAMA_API_KEY;
    if (!apiKey) throw new Error('OLLAMA_API_KEY missing');
    // Generalized on the model-discovery module (ollama collector): the HTTP
    // call, the sanitized errors and the last-good-on-disk cache live there.
    // The EXTERNAL behavior stays: the wired list filtered by what the API
    // declares live, and the full wired list when nothing is known.
    const layer = await sharedModelDiscovery.fetchEngineModels({
      engine: 'ollama-cloud', collector: 'ollama', baseUrl: 'https://ollama.com',
      apiKey, home, fetchImpl, timeoutMs: 2500, ttlMs: ttl, ...(opts.noCache ? { noCache: true } : {}),
    });
    // IL CONTRATTO ESTERNO NON CAMBIA (generalizzare «senza
    // cambiarne il comportamento esterno»). Un valore buono di ieri servito al
    // posto dell'API non e' una risposta di oggi: vale come "non si sa niente",
    // e allora si torna alla shortlist cablata intera. Solo `api` (o un valore
    // fresco, non stantio) dice cosa e' vivo adesso.
    const conosciuto = layer.status === 'api' || (layer.status === 'cache' && layer.stale === false);
    if (!conosciuto) throw new Error(layer.error || 'ollama-cloud discovery unavailable');
    const available = new Set(layer.apiModels.map((m) => m.id));
    const models = OLLAMA_CLOUD_MODELS.filter((name) => available.has(name));
    if (!models.length) throw new Error('no cloud models');
    ollamaCache = { at: now, models }; return [...models];
  } catch (_) {
    ollamaCache = { at: now, models: [...OLLAMA_CLOUD_MODELS] }; return [...OLLAMA_CLOUD_MODELS];
  }
}

// Una discovery esterna non deve mai consumare l'intero budget del bridge MCP
// (10 s): il caller ha ancora margine per serializzare la directory e fallire
// in modo diagnostico. Ogni futura discovery tramite binario deve usare lo
// stesso contratto bounded + negative-cache, non una retry ad ogni richiesta.
const EXTERNAL_DISCOVERY_TIMEOUT_MS = 5000;
let piCache = { at: 0, providers: {} };
let piInFlight = null;
function copyPiProviders(providers) {
  return Object.fromEntries(Object.entries(providers).map(([key, models]) => [key, [...models]]));
}

async function discoverPiModels(opts = {}) {
  const now = Date.now(); const ttl = opts.ttlMs === undefined ? 300000 : opts.ttlMs;
  // `at`, non il contenuto, rende valida anche una failure cacheata: una lista
  // vuota e' un risultato operativo, non il segnale di rilanciare un binario
  // eventualmente bloccato ad ogni richiesta.
  if (!opts.noCache && piCache.at > 0 && now - piCache.at < ttl) {
    return copyPiProviders(piCache.providers);
  }
  const home = opts.home || require('node:os').homedir();
  const binary = opts.binary || findBinary('pi', home);
  if (!binary) return {};
  if (!opts.noCache && piInFlight) return piInFlight;
  const execFileImpl = opts.execFileImpl || execFile;
  const load = async () => {
    try {
      const stdout = await new Promise((resolve, reject) => {
        execFileImpl(binary, ['--list-models'], {
          encoding: 'utf8', timeout: opts.timeoutMs === undefined ? EXTERNAL_DISCOVERY_TIMEOUT_MS : opts.timeoutMs,
          maxBuffer: 1024 * 1024,
        }, (err, out) => {
          if (err) reject(err); else resolve(String(out || ''));
        });
      });
      const providers = {};
      for (const line of stdout.split(/\r?\n/).slice(1)) {
        const [provider, model] = line.trim().split(/\s+/);
        if (!PROVIDER_ID_RE.test(provider || '') || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model || '')) continue;
        (providers[provider] ||= []).push(model);
      }
      for (const key of Object.keys(providers)) providers[key] = [...new Set(providers[key])];
      piCache = { at: now, providers };
      return copyPiProviders(providers);
    } catch (_) {
      // Cache negativa: una failure (timeout compreso) vale per il TTL intero.
      // Questo mantiene le route Fleet disponibili anche quando un binario di
      // discovery e' installato ma non risponde.
      // `noCache` e' un refresh diagnostico richiesto dall'operatore: se
      // fallisce non deve avvelenare una cache condivisa ancora valida.
      if (!opts.noCache) piCache = { at: now, providers: {} };
      return {};
    }
  };
  if (opts.noCache) return load();
  // load() assorbe gia' gli errori operativi. Il catch e' una cintura per una
  // futura regressione: chi aspetta il single-flight non deve mai ricevere un
  // rejection che renda la directory Fleet indisponibile.
  piInFlight = load().catch(() => ({})).finally(() => { piInFlight = null; });
  return piInFlight;
}

function describeManaged(spec, cfg = {}) {
  const extraModels = cfg.extraModels || null;
  const normalized = normalizeManagedSpec(spec, { extraModels });
  if (!normalized) {
    // Il rifiuto resta (i descrittori NON appartengono al profilo di una
    // cella: vengono dalla definizione dell'ENGINE, in `d.models` — due
    // soggetti diversi, mescolarli renderebbe ambiguo chi dichiara cosa). Ma
    // se la causa e' proprio questa, il messaggio generico "invalid managed
    // profile" manda a cercare ovunque tranne che nel posto giusto: dice
    // dove i descrittori vanno davvero.
    if (spec && typeof spec === 'object' && !Array.isArray(spec)
      && Object.prototype.hasOwnProperty.call(spec, 'models')) {
      return {
        configured: false,
        reason: '"models" non e\' un campo del profilo managed della cella — i descrittori dei modelli si dichiarano nella definizione dell\'ENGINE, nell\'array "models" del documento (schemaVersion/engines/cells/models), non qui',
      };
    }
    // Idem per i campi qwen ritirati: un vecchio fleet.json sperimentale che
    // ancora li porta merita un motivo che NOMINA il campo, non un generico
    // «invalid managed profile» (né, peggio, un «nessun Qwen trovato»: il
    // problema e' la definizione, non il PATH).
    const qwenRitirati = spec && typeof spec === 'object' && !Array.isArray(spec)
      ? QWEN_RETIRED_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(spec, k)) : [];
    if (qwenRitirati.length) {
      return {
        configured: false,
        reason: `the fields ${qwenRitirati.join(', ')} are no longer supported (0.9.83: Qwen 0.x only) — remove them from the definition; the client qualifies only stable 0.x releases (>= 0.27.2) found on PATH`,
      };
    }
    return { configured: false, reason: 'invalid managed profile' };
  }
  const home = cfg.home || require('node:os').homedir();
  const profile = profileFor(normalized.client, normalized.provider, normalized.credentialProfile || '');
  // Tracciamento di candidati (binary) e file credenziali che ESISTONO ma non
  // si sono potuti VERIFICARE (EACCES/ELOOP/ENOTDIR...). Il verdetto
  // (configured/authConfigured) non cambia: il discriminante e' CHI ha fallito,
  // non che ci sia stata un'eccezione. ENOENT = legittimo "non c'e'"; altro code
  // = "non ho potuto guardare", e il messaggio deve dirlo invece di collassarlo
  // in "not found" / "missing" (la stessa forma gia' chiusa in checkTermuxExec).
  const binaryBlocked = [];
  const credBlocked = [];
  // vl con `vlBinary` DICHIARATO: il binario dichiarato e' l'UNICO che conta
  // e il PATH non viene neppure consultato. Dichiarare un binario e' una
  // scelta esplicita dell'operatore: consultare il PATH in parallelo
  // renderebbe la dichiarazione inaffidabile — un binario dichiarato rotto
  // che si nasconde dietro un altro e' il difetto piu' pericoloso dei due,
  // perche' l'operatore crede di avviare una cosa e ne parte un'altra.
  //
  // Qui la risoluzione e' la STESSA che fa il ramo vl di resolveManagedEngine
  // (resolveVlBinary): stesso realpath, stesso file, quindi il gate che
  // interroga la versione e lo spawn parlano con lo stesso eseguibile.
  let binary = null;
  let vlBinaryError = '';
  if (normalized.client === 'vl' && normalized.vlBinary) {
    const declared = resolveVlBinary(normalized.vlBinary);
    if (declared.ok) binary = declared.resolved;
    else vlBinaryError = declared.reason;
  } else {
    // qwen: nessun selettore esplicito (i campi della preview 1.0 sono
    // ritirati): il candidato managed e' il normale `qwen` del PATH, con la
    // politica di trust di findBinary (owner proprio/root, regolare,
    // eseguibile, non world-writable) e la qualifica 0.x del gate sotto.
    binary = normalized.client === 'shell'
      ? resolveInteractiveShell({ ...cfg, home }, { blocked: binaryBlocked })
      : findBinary(normalized.client, home, { blocked: binaryBlocked });
  }
  // La scatola e' tenuta: dopo la chiamata porta anche i CONFLITTI fra file di
  // chiavi, calcolati dove i file si leggono in ordine.
  const credOut = { blocked: credBlocked };
  const cred = credential(profile, normalized, cfg, home, credOut);
  // Pi can resolve credentials from its own documented /login auth store. Do
  // not inspect or copy that store; delegate native-provider auth to Pi.
  const delegatedPiAuth = profile.client === 'pi' && profile.provider !== 'custom'
    && profile.delegatePiAuth !== false;
  // vl: l'autenticazione e' del runtime in OGNI variante (auth 'none', o chiave
  // Che sale per NOME via envPassthrough/ quando il profilo la dichiara). Il
  // verdetto configured non puo' dipendere da una credenziale che NexusCrew non
  // Possiede: il fail-closed giusto e' quello del, che NOMINA il nome mancante.
  const authConfigured = delegatedPiAuth || profile.auth === 'login' || profile.auth === 'none'
    || profile.client === 'vl' || !!cred.value;
  let configured = !!binary && authConfigured;
  let reason;
  if (vlBinaryError) {
    // Il binario dichiarato non e' utilizzabile: il motivo nomina il campo e
    // dichiara che NON c'e' ripiego. Nessun `client vl not found` — quello
    // direbbe il falso (il client c'e', e' il binario dichiarato a non
    // esserlo) e lascerebbe credere a un ripiego che non c'e'.
    reason = vlBinaryError;
  } else if (!binary) {
    reason = binaryBlocked.length
      ? `client ${profile.client} not confirmed: ${binaryBlocked.length === 1 ? 'a candidate could not be verified' : 'some candidates could not be verified'} (${binaryBlocked.map((b) => `${b.path} (${b.code})`).join('; ')}) — not "absent"`
      : `client ${profile.client} not found`;
  } else if (!authConfigured) {
    reason = cred.source === 'unreadable'
      ? `credential ${cred.envKey} not verifiable (file present but unreadable: ${credBlocked.map((b) => `${b.path} (${b.code})`).join('; ')}) — not "missing"`
      : `credential ${cred.envKey} missing — set it on this device`;
  } else {
    reason = 'ready';
  }
  // Agy e grok sono client primari supportati solo su Linux/macOS non-Termux.
  // Rilevazione Termux via termuxRuntimePaths (non solo process.platform): un
  // Node che riporta 'linux' sotto proot/Termux viene comunque intercettato.
  if (normalized.client === 'agy' || normalized.client === 'grok' || normalized.client === 'qwen') {
    const platform = cfg.platform || process.platform;
    const termux = platform === 'android' || termuxRuntimePaths(cfg.env || process.env, { platform, home }) !== null;
    if (termux || (platform !== 'linux' && platform !== 'darwin')) {
      configured = false;
      reason = `${normalized.client} non supportato su questa piattaforma (usa shell.local con command ${normalized.client})`;
    }
  }
  // qwen: il binario trovato va QUALIFICATO (release 0.x stabile >= 0.27.2 da
  // versione e help, in isolamento) prima di dichiarare il lancio disponibile.
  // Fail-closed e dichiarato; il dialetto qualificato viaggia in info.
  let qwenDialect = null;
  if (configured && normalized.client === 'qwen' && binary) {
    const gateQ = qwenVersionGate(binary, cfg);
    if (!gateQ.ok) {
      configured = false;
      reason = gateQ.reason;
    } else {
      qwenDialect = gateQ.dialect;
    }
  }
  // Endpoint dichiarato A MANO: l'esistenza del binario e della credenziale non
  // dice se l'indirizzo risponde. Un router spento risultava `ready` e lo si
  // scopriva facendo partire la cella. Il verdetto arriva dal chiamante quando
  // ha potuto attendere la sonda (`cfg.endpointVerdict`), oppure dalla cache
  // (lettura sincrona, mai bloccante). Gli engine di catalogo non si sondano:
  // li' l'indirizzo non e' una scelta di questo nodo.
  if (configured && normalized.baseUrl) {
    let verdict = cfg.endpointVerdict && typeof cfg.endpointVerdict === 'object' ? cfg.endpointVerdict : null;
    if (!verdict && cfg.endpointProbe && typeof cfg.endpointProbe.ensure === 'function') {
      try { verdict = cfg.endpointProbe.ensure(normalized.baseUrl); } catch (_) { verdict = null; }
    }
    if (verdict && verdict.state === 'unreachable') {
      configured = false;
      reason = verdict.reason || `endpoint unreachable: ${normalized.baseUrl}`;
    } else if (verdict && verdict.state === 'ready') {
      reason = 'ready';
    }
  }
  // Conflitto fra i file di chiavi: l'engine RESTA configurato — una chiave
  // valida c'e' e il client puo' partire — ma chi guarda deve sapere che la
  // stessa variabile e' definita altrove con un contenuto diverso. E' il caso
  // che sul campo si e' presentato come «la cella usa una chiave revocata»:
  // senza questo, l'unico modo di accorgersene era confrontare gli hash a mano.
  // Le impronte, mai i valori.
  if (configured) {
    const conflitti = Array.isArray(credOut.conflicts) ? credOut.conflicts : [];
    const mio = conflitti.find((c) => c && c.envKey === cred.envKey);
    if (mio && mio.others && mio.others.length) {
      const altri = mio.others.map((o) => o.path).join(', ');
      reason = `${reason === 'ready' ? 'ready ' : reason + ' '}(credential ${cred.envKey} also defined in ${altri} with a different value)`;
    }
  }
  const vlProfilesInfo = cfg.withVlProfiles && normalized.client === 'vl' && normalized.provider === 'native'
    ? describeVlProfiles(normalized, binary, vlBinaryError, cfg, home)
    : null;
  return {
    ...(vlProfilesInfo ? { vlProfiles: vlProfilesInfo } : {}),
    ...(qwenDialect ? { qwenDialect } : {}),
    client: profile.client, clientLabel: CLIENT_LABELS[profile.client], provider: profile.provider,
    credentialProfile: normalized.credentialProfile || '', model: normalized.model,
    permissionPolicy: normalized.permissionPolicy, protocol: normalized.protocol || profile.protocol,
    endpoint: normalized.baseUrl || profile.endpoint || '', auth: cred.envKey, authConfigured,
    credentialSourcePolicy: normalized.credentialSourcePolicy || 'auto',
    // cred.source e' gia' 'missing' quando non c'e' valore: non serve il
    // ternario che lo forzava. Cosi' una credenziale presente ma illeggibile
    // (source 'unreadable', authConfigured false) non viene collassata in
    // 'missing' — il discriminante e' CHI ha fallito, non il esito grezzo.
    credentialSource: cred.source,
    // Provenienza della credenziale risolta: path, mtime e impronta del valore
    // (MAI il valore). Presenti solo quando la sorgente e' un file.
    credentialPath: cred.path || '',
    credentialMtime: cred.mtime || 0,
    credentialHash8: cred.hash8 || '',
    // Conflitto fra i file di chiavi: la stessa variabile definita in piu' file
    // con contenuto diverso. `null` quando non c'e' — o quando i file dicono la
    // stessa cosa, che non e' un conflitto.
    credentialConflict: (() => {
      const list = Array.isArray(credOut.conflicts) ? credOut.conflicts : [];
      return list.find((c) => c && c.envKey === cred.envKey) || null;
    })(),
    configured,
    // Catalogo builtin del profilo PIU' i modelli dichiarati in
    // `definitions.models[]` per questo engine (o, legacy, per il profilo).
    // Senza l'unione un profilo custom — che catalogo non ha — elencava `[]`
    // anche con due modelli dichiarati: il boot li accettava (declaredFor) ma
    // la finestra, che legge da qui, non li mostrava.
    models: [...new Set([
      ...(profile.models || []),
      ...declaredModelsFor(extraModels, profile.id, cfg.engineId || null).map((m) => m.id),
    ])],
    defaultModel: profile.model || '',
    binary: binary || '', displayName: normalized.displayName || profile.label,
    reason,
  };
}

// Target-local, value-free status for a fixed catalog credential. The caller
// supplies only a profile already present in the public catalog, so this cannot
// be used as an arbitrary environment-variable oracle.
function describeCatalogCredential(client, provider, credentialProfile = '', cfg = {}) {
  const profile = profileFor(client, provider, credentialProfile);
  if (!profile || profile.auth === 'dynamic' || profile.auth === 'login' || profile.auth === 'none'
    || !ENV_KEY_RE.test(profile.auth || '')) return null;
  const home = cfg.home || require('node:os').homedir();
  const cred = credential(profile, {}, cfg, home, { blocked: [] });
  return {
    envKey: cred.envKey,
    authConfigured: !!cred.value,
    // cred.source e' gia' 'missing' quando non c'e' valore: non serve il
    // ternario che lo forzava. Cosi' una credenziale presente ma illeggibile
    // (source 'unreadable') non viene collassata in 'missing'.
    credentialSource: cred.source,
  };
}

function codexProviderArgs(id, name, baseUrl, envKey) {
  return [
    '-c', `model_provider=${JSON.stringify(id)}`, '-c', `model_providers.${id}.name=${JSON.stringify(name)}`,
    '-c', `model_providers.${id}.base_url=${JSON.stringify(baseUrl)}`, '-c', `model_providers.${id}.env_key=${JSON.stringify(envKey)}`,
    '-c', `model_providers.${id}.wire_api="responses"`,
  ];
}

function codexCommandAuthProviderArgs(id, name, baseUrl, command, args) {
  return [
    '-c', `model_provider=${JSON.stringify(id)}`, '-c', `model_providers.${id}.name=${JSON.stringify(name)}`,
    '-c', `model_providers.${id}.base_url=${JSON.stringify(baseUrl)}`,
    '-c', `model_providers.${id}.wire_api="responses"`,
    '-c', `model_providers.${id}.auth.command=${JSON.stringify(command)}`,
    '-c', `model_providers.${id}.auth.args=${JSON.stringify(args)}`,
    '-c', `model_providers.${id}.auth.timeout_ms=5000`,
    '-c', `model_providers.${id}.auth.refresh_interval_ms=300000`,
  ];
}

function ensureKimiClaudeConfig(home) {
  return ensurePrivateClaudeConfig(home, 'kimi-code', 'Kimi Code', true);
}

function ensureAlibabaClaudeConfig(home) {
  return ensurePrivateClaudeConfig(home, 'alibaba-token-plan', 'Alibaba Token Plan', false);
}

// Un profilo Claude privato esiste per separare le CREDENZIALI, ma Claude tiene
// la configurazione MCP nello STESSO file: isolando l'una si e' isolata anche
// l'altra, e una cella su quei profili partiva senza nessuno strumento — niente
// memoria, niente `nc_notify`, niente `webfetch`. Non e' un difetto
// dell'isolamento: e' una conseguenza di dove Claude tiene le due cose.
//
// Si passa il file principale COME SORGENTE invece di copiarne il contenuto.
// Misurato: quelle definizioni portano `env` con una password Nextcloud e due
// chiavi API — copiarle avrebbe messo dei segreti in un secondo file, cioe' un
// altro posto da ruotare e da cui possono uscire, proprio dentro la directory
// che serve a tenerli separati.
//
// Niente `--strict-mcp-config`: la configurazione di progetto deve continuare a
// valere, ed e' il punto in cui si innestera' un elenco per-cella.
//
// UN SOLO TOKEN, con l'uguale. `--mcp-config` e' VARIADICO e nella forma
// spaziata consuma ogni argomento successivo che non inizi per `-` — compreso
// il prompt della cella, che viene accodato come posizionale in fondo
// all'argv. Misurato sul client installato:
//   --mcp-config <file> ciao-prompt -> «MCP config file not found: .../ciao-prompt»
//   --mcp-config=<file> ciao-prompt -> nessun errore, un solo file letto
// Non riportarlo alla forma spaziata «per leggibilita'»: rompe ogni cella che
// abbia un prompt, cioe' quelle vere.
//
// Fail-safe: un file assente, illeggibile o senza `mcpServers` non aggiunge il
// flag. Senza strumenti si lavora peggio; con un flag che punta al vuoto la
// cella non parte affatto.
function sharedMcpArgs(home) {
  const file = path.join(home, '.claude.json');
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 8 * 1024 * 1024) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const servers = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.mcpServers : null;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)
      || !Object.keys(servers).length) return [];
  } catch (_) {
    return [];
  }
  return [`--mcp-config=${file}`];
}

// Quali server MCP esistono, per NOME. Si guarda dove il client li prende.
// Non si legge nient'altro di quei file: servono solo i nomi.
//
// TRE SORGENTI, non due. Il local scope vive nello STESSO file della
// configurazione utente ma in un ramo diverso — `projects[<cwd>].mcpServers`,
// indicizzato sul percorso assoluto — ed e' reale: su questa installazione nove
// progetti ne hanno, fra cui la directory di lavoro delle celle. Dimenticarlo
// significava che un elenco parziale non negava server che la sessione carica
// davvero, e l'operatore avrebbe creduto di averli esclusi.
//
// RESTANO FUORI, e non sono enumerabili da qui: plugin, connettori claude.ai e
// la configurazione gestita di sistema. Per quelli l'unica esclusione certa e'
// `mcp: []`, che usa il jolly e non dipende da nessuna enumerazione. La finestra
// lo dice all'operatore invece di lasciarglielo credere.
function knownMcpServerNames(home, cwd) {
  const nomi = new Set();
  const raccogli = (servers) => {
    if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
      for (const nome of Object.keys(servers)) nomi.add(nome);
    }
  };
  const leggi = (file) => {
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 8 * 1024 * 1024) return null;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_) { return null; /* un file assente o illeggibile non e' un errore qui */ }
  };
  const utente = leggi(path.join(home, '.claude.json'));
  if (utente) {
    raccogli(utente.mcpServers);
    const progetti = utente.projects;
    if (typeof cwd === 'string' && cwd && progetti && typeof progetti === 'object' && !Array.isArray(progetti)) {
      const voce = progetti[cwd];
      if (voce && typeof voce === 'object' && !Array.isArray(voce)) raccogli(voce.mcpServers);
    }
  }
  if (typeof cwd === 'string' && cwd) {
    const progetto = leggi(path.join(cwd, '.mcp.json'));
    if (progetto) raccogli(progetto.mcpServers);
  }
  return nomi;
}

// Gli strumenti MCP che questa cella deve avere, per NOME.
//
// SI CONCEDE NEGANDO IL COMPLEMENTO, non permettendo l'eccezione. Misurato sul
// client installato, in tre configurazioni, perche' l'intera funzione poggia su
// questo — `mcp: []` PROMETTE che non ci sono strumenti:
//   1. deny e allow nello STESSO file  -> vince il deny;
//   2. deny e allow in DUE sorgenti `--settings` distinte -> vince il deny;
//   3. un `allow` di progetto in un workspace non fidato viene ignorato dal
//      client prima ancora di arrivare al confronto.
// Non e' provato il caso di un `allow` a livello utente in un workspace fidato:
// richiederebbe di modificare la configurazione reale dell'operatore. Dato il
// verso costante delle prime due, l'attesa e' che il deny vinca anche li'.
//
// `mcp: []` usa il jolly, e questo caso e' ESATTO: non dipende da quali server
// esistono ne' da dove arrivano. E' la cella di cui non ci si fida, ed e' giusto
// che sia il caso senza approssimazioni.
//
// Un elenco parziale nega il complemento di cio' che si riesce a enumerare
// (le tre sorgenti in `knownMcpServerNames`). RESIDUO DICHIARATO: plugin,
// connettori e configurazione gestita di sistema non sono enumerabili da qui, e
// un server che arrivasse da li' non verrebbe negato. Non lo nascondo dietro un
// nome rassicurante: chi vuole la garanzia certa usa `mcp: []`, e la finestra
// lo dice.
//
// Nessun file per cella: la lista viaggia in argv e contiene SOLO NOMI. Le
// definizioni — e le credenziali che alcune portano nel proprio `env` — restano
// nell'unico posto dove vivono.
//
// Forma con l'uguale, come `--mcp-config`: un solo token, cosi' nessun argomento
// successivo puo' essere inghiottito.
function cellMcpDeny(home, cell) {
  const voluti = cell && Array.isArray(cell.mcp) ? cell.mcp : null;
  if (!voluti) return null;
  if (!voluti.length) return ['mcp__*'];
  const concessi = new Set(voluti);
  return [...knownMcpServerNames(home, cell.cwd)]
    .filter((nome) => !concessi.has(nome)).sort().map((nome) => `mcp__${nome}`);
}

// --- stato attivita' dagli hook ---------------------------------------------
//
// Le celle Claude pubblicano il proprio stato di turno con gli hook di Claude
// Code, invece di lasciarlo dedurre dal titolo del pane — che non lo prova
// (il glifo `✳` sta sia su una cella al lavoro sia su una ferma).
//
// Il canale e' lo STESSO `--settings` che la cella riceve gia' per il deny MCP:
// un solo token composto, non due sorgenti distinte. Dove quel token oggi non
// esiste (ramo strict) ne nasce uno che porta SOLO gli hook.
//
// Il client `claude` li riceve via `--settings` (sotto). Il client codex e
// codex-vl li riceve in forma `-c` (lib/fleet/codex-hooks.js), con la stessa
// matrice evento->stato e lo stesso scrittore — e li riceve SOLO su versioni
// provate, perche' la fiducia dell'hook dipende dall'hash di quella versione.
// Gli altri motori (pi, shell) restano senza canale: la UI li mostra «non
// verificati», che e' cio' che si sa di loro. Non si inventa uno stato che
// nessuno pubblica.

// Gli eventi REGISTRATI, quelli misurati su Claude Code 2.1.280. `StopFailure`
// non compare perche' su quella versione NON esiste: registrarlo sarebbe una
// riga che non scatta mai.
const EVENTI_ATTIVITA = Object.freeze([
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
  'SubagentStop', 'Stop', 'PermissionRequest', 'Notification', 'SessionEnd',
]);

// La root dei file per-cella. `cfg.filesRoot` c'e' quando la risoluzione arriva
// dal server (che la porta nella propria cfg); alcuni chiamanti — i test in
// isolamento — non la passano. In quel caso la si ricava dalla STESSA fonte di
// configurazione invece di aggiungere un parametro che nessuno passerebbe:
// `defaults()` e' baseDefaults + env (quindi onora NEXUSCREW_FILES_ROOT) e NON
// legge il config.json del device, che e' esattamente cio' che serve a un
// chiamante che non ha una cfg.
//
// Il ripiego, pero', resolve nella home dell'operatore: una run di test che
// se lo trova sotto i piedi scrive i record di lancio nello store VERO. Se la
// caduta sta per avvenire in una run di test dichiarata — marcatori ESPLICITI
// del runner: `NEXUSCREW_TEST_HOME_ROOT`, che imposta tests/run-isolated.js, e
// `NODE_TEST_CONTEXT`, che imposta il runner `--test` di node; nessuna
// euristica su path o argv — la mancanza fa rumore invece di scrivere: throw
// con codice stabile. In produzione nessuno dei due marcatori esiste e il
// comportamento resta identico a oggi.
function filesRootDi(cfg) {
  if (cfg && typeof cfg.filesRoot === 'string' && cfg.filesRoot) return cfg.filesRoot;
  if (process.env.NEXUSCREW_TEST_HOME_ROOT || process.env.NODE_TEST_CONTEXT) {
    const error = new Error('filesRoot mancante nella cfg durante una run di test: il ripiego scriverebbe nello store NexusFiles reale; dichiara cfg.filesRoot dentro la root temporanea del test');
    error.code = 'FILES_ROOT_REQUIRED_IN_TEST';
    throw error;
  }
  try {
    const r = require('../config.js').defaults().filesRoot;
    return typeof r === 'string' && r ? r : null;
  } catch (_) { return null; }
}

// Quoting POSIX: il comando di un hook e' una stringa che il client esegue con
// la shell, e percorso dello script e directory di sessione possono contenere
// spazi. Il singolo apice si rappresenta chiudendo, escapando e riaprendo —
// l'unico modo che funziona anche dentro una stringa gia' quotata.
function virgolette(valore) {
  return `'${String(valore).replace(/'/g, "'\\''")}'`;
}

// Comando di UN hook. `process.execPath` e' il node che sta eseguendo il
// server: e' lo stesso interprete che deve eseguire lo script, senza dipendere
// dal PATH della cella.
function comandoHook(evento, script, dirSessione, generazione) {
  const parti = [
    virgolette(process.execPath), virgolette(script),
    '--event', virgolette(evento), '--dir', virgolette(dirSessione),
  ];
  if (generazione) parti.push('--gen', virgolette(generazione));
  return parti.join(' ');
}

// Oggetto `hooks` per la settings della cella, oppure null quando non e'
// iniettabile (cella senza sessione tmux: senza nome non c'e' dove scrivere).
function cellActivityHooks(cell, cfg) {
  // Opt-out esplicito. Serve a due cose: un operatore che non vuole hook nella
  // cella, e il test che confronta gli argomenti di lancio con e senza — un
  // confronto che gira sulla STESSA strada di codice, non su una copia.
  if (cfg && cfg.activityHooks === false) return null;
  if (!cell || typeof cell.tmuxSession !== 'string' || !cell.tmuxSession) return null;
  const root = filesRootDi(cfg);
  if (!root) return null;
  const script = path.join(__dirname, '..', '..', 'bin', 'nc-activity-hook.js');
  try { if (!fs.statSync(script).isFile()) return null; } catch (_) { return null; }
  const dirSessione = path.join(root, cell.tmuxSession);
  const generazione = cfg && typeof cfg.activityGeneration === 'string' && cfg.activityGeneration
    ? cfg.activityGeneration : null;
  // QUI NON SI SCRIVE NIENTE SU DISCO. La generazione viaggia negli argv degli
  // hook e nel payload del broker; a scriverla e' `cell-exec`, che gira DENTRO
  // la sessione tmux appena creata — quindi solo per il vincitore della
  // new-session — e lo fa prima di avviare il client (cell-exec.js: la
  // generazione su disco e' quella del client che gira davvero). Scriverla qui
  // significava scriverla anche per chi stava per perdere la corsa: sul disco
  // restava la generazione del perdente, che non e' quella di nessun lancio
  // vivo, e ogni evento del vincitore veniva scartato al lettore.
  const hooks = {};
  for (const evento of EVENTI_ATTIVITA) {
    const voce = { hooks: [{ type: 'command', command: comandoHook(evento, script, dirSessione, generazione) }] };
    // `matcher: '*'` SOLO sui due eventi tool: e' la forma misurata su Claude Code 2.1.280.
    // `Notification` viaggia senza matcher di proposito — filtrare per tipo
    // dalla settings significherebbe affidarsi a una semantica di matcher che
    // non e' stata misurata, e un matcher sbagliato spegnerebbe in silenzio
    // l'unico segnale di «attesa permesso». Il filtro per tipo lo fa lo script.
    if (evento === 'PreToolUse' || evento === 'PostToolUse') voce.matcher = '*';
    hooks[evento] = [voce];
  }
  // `script` e `generazione` escono insieme agli hooks perche' servono anche al
  // canale codex, che ricompone lo stesso comando in forma `-c`.
  return { hooks, dirSessione, script, generazione };
}

// L'argomento `--settings` della cella: deny MCP e hook in UN SOLO oggetto.
// Due sorgenti distinte sarebbero tecnicamente sicure per il deny (misurato:
// con due `--settings` vince il deny), ma un oggetto solo e' cio' che si puo'
// confrontare campo per campo con quello di prima — ed e' il confronto che
// dimostra che l'unica chiave aggiunta e' `hooks`.
function cellSettingsArgs(home, cell, attivita) {
  const deny = cellMcpDeny(home, cell);
  const out = {};
  if (deny && deny.length) out.permissions = { deny };
  if (attivita) out.hooks = attivita.hooks;
  if (!Object.keys(out).length) return [];
  return [`--settings=${JSON.stringify(out)}`];
}

// Definizioni MCP note, per NOME -> definizione (la prima sorgente che dichiara
// il nome vince). Le SORGENTI sono le stesse dei nomi in `knownMcpServerNames`
// (config utente, suo ramo per-progetto, .mcp.json della cwd), precedute da
// eventuali file extra — per i profili Claude isolati la propria config, che
// altrimenti sparirebbe dall'enumerazione. Solo LETTURA: le definizioni non
// vengono mai modificate, riprese e ridistribuite tali quali.
function collectMcpServerDefs(home, cwd, extraFiles = []) {
  const leggi = (file) => {
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 8 * 1024 * 1024) return null;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_) { return null; /* assente o illeggibile non e' un errore qui */ }
  };
  const defs = new Map();
  const raccogli = (servers) => {
    if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
      for (const [nome, def] of Object.entries(servers)) {
        if (def && typeof def === 'object' && !Array.isArray(def) && !defs.has(nome)) defs.set(nome, def);
      }
    }
  };
  for (const file of extraFiles) {
    const parsed = typeof file === 'string' ? leggi(file) : null;
    if (parsed) raccogli(parsed.mcpServers);
  }
  const utente = leggi(path.join(home, '.claude.json'));
  if (utente) {
    raccogli(utente.mcpServers);
    const progetti = utente.projects;
    if (typeof cwd === 'string' && cwd && progetti && typeof progetti === 'object' && !Array.isArray(progetti)) {
      const voce = progetti[cwd];
      if (voce && typeof voce === 'object' && !Array.isArray(voce)) raccogli(voce.mcpServers);
    }
  }
  if (typeof cwd === 'string' && cwd) {
    const progetto = leggi(path.join(cwd, '.mcp.json'));
    if (progetto) raccogli(progetto.mcpServers);
  }
  return defs;
}

// Il file MCP PER CELLA del materializzatore: contiene le definizioni dei SOLO
// server concessi, copiate tali quali dalle sorgenti (che portano `env` con
// credenziali per alcuni server). Duplicare quelle definizioni e' il prezzo
// del sottoinsieme esatto — il file per profilo unico non puo' esprimere un
// sottoinsieme per cella senza un allowlist del client, e l'allowlist esclusiva
// vuole proprio un file. Il prezzo si paga nel regime di permessi piu' stretto
// che esiste fuori dallo store credenziali: directory 0700, file 0600, tutto
// sotto ~/.nexuscrew (la stessa classe di privacy di providers.env), scritto
// atomicamente e RIGENERATO a ogni up (nessun valore accumulato, nessuna
// copia stantia), mai loggato: il contenuto non tocca nessun log né output.
// DICHARIAZIONE DI PROVENIENZA: questo file e' DERIVATO — la fonte di verita'
// restano le sorgenti originali, e la provenienza delle credenziali (doctor)
// non lo elenca e non lo considerera' mai una sorgente di conflitto.
function writeCellMcpConfig(cellId, concessi, home, defs) {
  const dir = path.join(home, '.nexuscrew', 'cell-mcp');
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('unsafe per-cell MCP directory');
    // Strettisce, mai allarga: permessi piu' larghi di 0700 tornano a 0700; una
    // directory resa NON scrivibile (operatore, manutenzione) resta tale — e
    // il fallimento di scrittura e' il rifiuto del launch, non un launch con
    // la superficie sbagliata.
    if (st.mode & 0o077) fs.chmodSync(dir, 0o700);
  } catch (e) {
    if (e.code === 'ENOENT') fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    else throw e;
  }
  const servers = {};
  // Il canale operatore (nexuscrew) e' CORE: entra nel file anche se la cella
  // non lo ha nominato — senza, la cella dichiarata perderebbe `nc_*`.
  const nomi = new Set(concessi);
  if (defs.has('nexuscrew')) nomi.add('nexuscrew');
  for (const nome of [...nomi].sort()) {
    const def = defs.get(nome);
    if (!def) continue; // difesa residua: il preflight ora rifiuta i nomi dichiarati sconosciuti prima di arrivare qui
    servers[nome] = def;
  }
  const target = path.join(dir, `${cellId}.json`);
  const tmp = path.join(dir, `.${cellId}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
  return target;
}

// La superficie codex NOTA alla config utente, letta con un parse TOML
// minimale e DELIBERATAMENTE superficie: servono solo i NOMI dei server
// (`[mcp_servers.<nome>]`) e delle skill (`[[skills.config]]` con name) da
// poter spegnere nel profilo per cella. La config utente non viene mai
// toccata: il profilo e' un LAYER di riduzione che la legge e basta.
function codexSurfaceNames(configToml) {
  const testo = typeof configToml === 'string' ? configToml : '';
  const servers = [...testo.matchAll(/^[ \t]*\[mcp_servers\.([A-Za-z0-9_-]+)\][ \t]*$/gm)].map((m) => m[1]);
  const skills = [...testo.matchAll(/\[\[skills\.config\]\]([^[]*)/g)]
    .map((m) => (m[1].match(/^[ \t]*name[ \t]*=[ \t]*"([^"]+)"/m) || [])[1])
    .filter(Boolean);
  return { servers: [...new Set(servers)], skills: [...new Set(skills)] };
}

// Il profilo per cella di codex/codex-vl (profilo v2: <CODEX_HOME>/<nome>
// .config.toml, lanciato con -p). STESSA SEMANTICA DEL CLAUDE, tradotta nei
// meccanismi nativi del client: la chiave `mcp` spegne i server NON concessi
// (enabled = false — i concessi non si ridichiarano, ereditano dal layer
// base); `ondemand` mette omit_tools_from = ["direct"] (scopribili via tool
// search, non attivi); `skills` spegne le skill NON concesse enumerate nella
// config. Chiave assente = nessuna riduzione per quella chiave. RESIDUO
// DICHIARATO: server/skill definiti fuori dalla config utente (config di
// progetto, config gestita) non sono enumerabili da qui e restano — come per
// il claude legacy, chi vuole il caso esatto dichiara e verifica. Il file e'
// atomico, 0600, rigenerato a ogni up, mai loggato; la config utente non e'
// mai modificata.
// La config utente di codex letta con gli stessi criteri del materializzatore:
// mai modificata, mai loggata; assente/symlink/oversize = catalogo vuoto.
function readCodexUserToml(codexHome) {
  try {
    const st = fs.lstatSync(path.join(codexHome, 'config.toml'));
    if (!st.isSymbolicLink() && st.isFile() && st.size <= 8 * 1024 * 1024) {
      return fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    }
  } catch (_) { /* config assente: niente da enumerare, il profilo e' vuoto */ }
  return '';
}

// Superficie codex della config utente come TABELLE strutturate. Il parse e'
// TOML vero (smol-toml), non la regex dei soli nomi di codexSurfaceNames: al
// writer servono i blocchi completi dei server per copiare il trasporto, e
// nomi quotati, sottotabelle e valori composti escono corretti. Una config
// utente presente ma non parseabile e' un errore (fail-closed): si rifiuta il
// profilo intero invece di emetterne uno che non ridurrebbe nulla.
function codexSurfaceTables(configToml) {
  const testo = typeof configToml === 'string' ? configToml : '';
  if (!testo.trim()) return { servers: new Map(), skills: [] };
  let doc;
  try {
    doc = toml.parse(testo);
  } catch (e) {
    const err = new Error(`config utente non parseabile come TOML: ${e.message}`);
    err.code = 'CODEX_USER_TOML_INVALID';
    throw err;
  }
  const raw = doc.mcp_servers && typeof doc.mcp_servers === 'object' && !Array.isArray(doc.mcp_servers)
    ? doc.mcp_servers
    : {};
  const servers = new Map();
  for (const [nome, tabella] of Object.entries(raw)) {
    if (tabella && typeof tabella === 'object' && !Array.isArray(tabella)) servers.set(nome, tabella);
  }
  const voci = Array.isArray(doc.skills && doc.skills.config) ? doc.skills.config : [];
  const skills = [...new Set(voci
    .filter((s) => s && typeof s === 'object' && typeof s.name === 'string' && s.name)
    .map((s) => s.name))];
  return { servers, skills };
}

// Rami di trasporto MCP e chiavi MINIME che soddisfano la validazione del
// client: per stdio basta `command`, per streamable_http solo `url`. Per uno
// SPENTO si copia solo questo: `args`, `env`, `http_headers`,
// `bearer_token_env_var` e simili non servono a far passare il layer e sono
// i campi che portano segreti (un token puo stare anche in `args`) — un file
// derivato e rigenerato non deve duplicarli. Per un on-DEMAND si copia
// invece la definizione INTEGRALE della tabella base: quel server e
// concesso, il segreto gli compete, e la copia identica non puo introdurre
// invalidita' nuove (la base valida resta valida).
const TRASPORTO_MCP_STDIO = ['command'];
const TRASPORTO_MCP_HTTP = ['url'];

function ramoTrasporto(tabella) {
  if (tabella && tabella.command !== undefined) return 'stdio';
  if (tabella && tabella.url !== undefined) return 'http';
  const err = new Error('server MCP senza trasporto riconoscibile (command/url) nella config utente');
  err.code = 'CODEX_MCP_TRANSPORT_UNKNOWN';
  throw err;
}

function trasportoMinimo(tabella) {
  const campi = ramoTrasporto(tabella) === 'stdio' ? TRASPORTO_MCP_STDIO : TRASPORTO_MCP_HTTP;
  const out = {};
  for (const k of campi) {
    if (tabella[k] !== undefined) out[k] = tabella[k];
  }
  return out;
}

function writeCellCodexProfile(cellId, declared, codexHome) {
  const nome = `nexuscrew-${String(cellId).replace(/\./g, '_')}`;
  const target = path.join(codexHome, `${nome}.config.toml`);
  const configToml = readCodexUserToml(codexHome);
  const { servers, skills } = codexSurfaceTables(configToml);
  const mcpConcessi = new Set(declared.mcp || []);
  const ondemand = new Set(declared.ondemand || []);
  const skillConcesse = new Set(declared.skills || []);
  const nomiServer = [...servers.keys()].sort();
  const profilo = {};
  // OGNI tabella MCP emessa e' valida ANCHE DA SOLA: il write path
  // del client (config/batchWrite) valida il layer attivo PRIMA del documento
  // fuso (config_manager_service.rs: get_active_user_layer -> validate_config),
  // quindi una tabella ridotta senza trasporto romperebbe il salvataggio.
  // Copiare il trasporto non avvia gli spenti: restano `enabled = false`, e
  // il connection manager non li itera (connection_manager.rs). Spento =
  // minimo che soddisfa la validazione (mai segreti); on-demand = definizione
  // effettiva del layer base con la sola chiave di differimento sopra.
  if (declared.mcp !== undefined) {
    const tabelle = {};
    for (const s of nomiServer.filter((n) => !mcpConcessi.has(n))) {
      tabelle[s] = { ...trasportoMinimo(servers.get(s)), enabled: false };
    }
    if (Object.keys(tabelle).length) profilo.mcp_servers = tabelle;
  }
  // `omit_tools_from` NON e' una chiave di root: in codex e' un campo della
  // tabella del SINGOLO server (codex-rs/config/src/mcp_types.rs:223/:364) —
  // a root viene ignorato in silenzio e l'on-demand non funzionerebbe mai.
  // Un server on-demand e' CONCESSO ma differito: enabled resta il default e
  // la tabella riproduce la definizione del layer base (valida da sola) con
  // la sola chiave di differimento sopra. Uno spento (non concesso con
  // `mcp` dichiarata) non prende una seconda tabella: TOML vieta i duplicati
  // e enabled = false resta il volere piu' restrittivo. Nomi ondemand non
  // presenti nella config utente non generano tabelle (ignorati; la vista li
  // segnala).
  if (ondemand.size) {
    const spenti = declared.mcp !== undefined
      ? new Set(nomiServer.filter((n) => !mcpConcessi.has(n)))
      : new Set();
    const tabelle = profilo.mcp_servers || (profilo.mcp_servers = {});
    for (const s of nomiServer.filter((n) => ondemand.has(n) && !spenti.has(n))) {
      // Anche l'on-demand deve essere valido da solo: la copia integrale del
      // layer base contiene il trasporto se il layer base e' valido; se non
      // ce l'ha, rifiuta invece di emettere una tabella invalida.
      ramoTrasporto(servers.get(s));
      tabelle[s] = { ...servers.get(s), omit_tools_from: ['direct'] };
    }
    if (!Object.keys(tabelle).length) delete profilo.mcp_servers;
  }
  if (declared.skills !== undefined) {
    const nonConcesse = skills.filter((n) => !skillConcesse.has(n));
    if (nonConcesse.length) {
      profilo.skills = { config: nonConcesse.map((name) => ({ name, enabled: false })) };
    }
  }
  const righe = [
    '# Generated by NexusCrew for this cell: reduces (never widens) the surface',
    '# declared in config.toml, which NexusCrew never modifies.',
    '# MCP transport fields are copied from config.toml: every table here is',
    '# valid on its own (the client validates this layer standalone on write).',
  ];
  const corpo = Object.keys(profilo).length ? toml.stringify(profilo).trimEnd() : '';
  const testo = corpo ? `${righe.join('\n')}\n\n${corpo}\n` : `${righe.join('\n')}\n`;
  const tmp = path.join(codexHome, `.${nome}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, testo, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
  return target;
}

function ensurePrivateClaudeConfig(home, profileId, label, penguinMode) {
  const nexusDir = path.join(home, '.nexuscrew');
  const profilesDir = path.join(nexusDir, 'claude-profiles');
  const configDir = path.join(profilesDir, profileId);
  safePrivateDir(nexusDir, { create: true });
  safePrivateDir(profilesDir, { create: true });
  safePrivateDir(configDir, { create: true });
  const file = path.join(configDir, '.claude.json');
  let current = {};
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || (st.mode & 0o077) || st.size > 256 * 1024
      || (typeof process.getuid === 'function' && st.uid !== process.getuid())) {
      throw new Error(`unsafe ${label} Claude config`);
    }
    current = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!current || typeof current !== 'object' || Array.isArray(current)) throw new Error(`invalid ${label} Claude config`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const next = { ...current, hasCompletedOnboarding: true,
    ...(penguinMode ? { penguinModeOrgEnabled: true } : {}) };
  if (current.hasCompletedOnboarding === true
    && (!penguinMode || current.penguinModeOrgEnabled === true)) return configDir;
  const tmp = path.join(configDir, `.claude.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
  return configDir;
}

// Il file .ts generato NON e' il consumatore — Pi lo E'. Un test che
// legge solo il file resta verde su un'estensione che Pi rifiuta a runtime.
// CONTRATTO REALE che Pi (@earendil-works/pi-coding-agent 0.80.10) impone a
// ogni modello di `pi.registerProvider(id, {models: [...]})` — fonte:
// core/extensions/types.d.ts, interface ProviderModelConfig (JSDoc del pacchetto
// installato, non dedotto). Campi OBBLIGATORI: id, name, reasoning, input
// (array "text"|"image"), cost ({input,output,cacheRead,cacheWrite}),
// contextWindow, maxTokens. `input` mancante fa THROW dentro Pi la prima volta
// che un tool consulta le capability del modello (es. core/tools/read.js:
// `model.input.includes("image")` — TypeError su undefined, misurato e
// riprodotto con il modulo Pi reale). I descrittori grezzi dichiarati
// dall'operatore in `d.models` (via parseModel: id, engine, label?,
// contextWindow, maxTokens, reasoning) NON hanno name/input/cost — vanno
// arricchiti PRIMA di finire nell'estensione, mai passati cosi' come sono.
function toPiModelConfig(m) {
  return {
    id: m.id,
    name: m.label || m.id,
    reasoning: m.reasoning === true,
    input: m.vision === true ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow || 128000,
    maxTokens: m.maxTokens || 16384,
  };
}

// `declaredModels` (opzionale) sono i descrittori dichiarati per l'ENGINE
// (via declaredModelsFor), per il ramo Pi CUSTOM — stesso motivo/stessa fonte
// di customCatalogFor, mai letti da `spec.models`. Il ramo Pi NON-custom
// (profile.piExtension) continua a passare `models` dentro l'oggetto spec-like
// come sempre: e' un catalogo STATICO cablato nel codice (es. alibaba-token-
// plan), GIA' nella forma completa che Pi si aspetta — un caso diverso, non
// toccato da quel difetto. `declaredModels`, quando presente, ha priorita', ed e'
// sempre passato per toPiModelConfig (mai i descrittori grezzi cosi' come sono).
function writePiProviderExtension(spec, home, declaredModels) {
  const dir = path.join(home, '.nexuscrew', 'pi-providers');
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('unsafe Pi provider extension directory');
  } catch (e) {
    if (e.code === 'ENOENT') fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    else throw e;
  }
  fs.chmodSync(dir, 0o700);
  const target = path.join(dir, `${spec.providerId}.ts`);
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error('refusing symlink Pi provider extension');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const definition = {
    name: spec.displayName,
    baseUrl: spec.baseUrl,
    apiKey: spec.apiKey || `$${spec.envKey}`,
    authHeader: true,
    api: spec.protocol,
    models: (Array.isArray(declaredModels) && declaredModels.length ? declaredModels.map(toPiModelConfig)
      : (Array.isArray(spec.models) && spec.models.length ? spec.models : null)) || [{
      id: spec.model, name: spec.model, reasoning: false, input: ['text'],
      contextWindow: 128000, maxTokens: 16384,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
  };
  const source = `// Generated by NexusCrew. Contains environment references only, never secret values.\nexport default function (pi) {\n  pi.registerProvider(${JSON.stringify(spec.providerId)}, ${JSON.stringify(definition, null, 2)});\n}\n`;
  const tmp = path.join(dir, `.${spec.providerId}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, source, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
  return target;
}

// Per-cell prompt for the vl runtime: since 0.3.1 vl reads
// VL_SYSTEM_APPEND_FILE and composes the file on its own system (VL_SYSTEM
// keeps its "replace" meaning and is untouched: a live wrapper depends on it).
// The file carries the cell prompt and the MCP companion instructions: vl has
// no MCP client, that is the only point where the text reaches it.
// forma e stesso posto di writePiProviderExtension: generato sotto
// ~/.nexuscrew, atomico (tmp+rename), mai credenziali — il contenuto e'
// cell.prompt piu' testo statico, nessun valore letto dalle sorgenti
// credenziali. Il require e' volutamente lazy: companionInstructions vive nel
// server MCP, che trascina config/auth/audio; managed.js e' caricato da tutto
// il fleet e non deve pagarselo a ogni load.
function writeVlCellPrompt(cell, home) {
  // cell.id e' gia' validato (CELL_ID_RE, definitions.js), ma qui si difende
  // da solo e PER PRIMO: '.' e '..' passano quella RE e come nome file sono
  // traversal — un path non si costruisce da un id senza escluderli, e il
  // rifiuto avviene prima di toccare il disco.
  const id = typeof cell?.id === 'string' ? cell.id : '';
  if (!id || id === '.' || id === '..' || id.includes('/')) throw new Error('unsafe vl cell id');
  // La difesa della directory e' safePrivateDir (gia' la regola vigente di
  // ~/.nexuscrew: contiene lo store credenziali), su ENTRAMBI i livelli —
  // difendere solo vl-prompts lascerebbe passare un symlink sul genitore e
  // scriverebbe altrove. Fallire qui degrada (dichiarato), non scrive.
  const base = path.join(home, '.nexuscrew');
  safePrivateDir(base, { create: true });
  const dir = path.join(base, 'vl-prompts');
  safePrivateDir(dir, { create: true });
  const target = path.join(dir, `${id}.md`);
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error('refusing symlink vl cell prompt');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const { companionInstructions } = require('../mcp/server.js');
  const prompt = String(cell?.prompt || '').trim();
  const source = `${prompt ? `${prompt}\n\n` : ''}${companionInstructions()}\n`;
  const tmp = path.join(dir, `.${id}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, source, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
  return target;
}

// Prima versione del runtime vl che legge VL_SYSTEM_APPEND_FILE. Sotto questa
// soglia la variabile e' ignorata IN SILENZIO (misurato: su 0.1.0 lo stesso
// comando tira dritto fino al controllo TTY; su 0.3.1 fallisce nominando il
// path) — quindi la promessa si fa solo se il binario sul nodo la puo'
// mantenere. Il confronto e' per campi, non per stringa: '0.10.0' > '0.3.1'.
const VL_SYSTEM_APPEND_MIN = [0, 3, 1];

// Probe della versione del binario vl sul nodo. `vl --version` esce subito
// (niente TUI); un timeout comunque difende dai binari che invece restano
// appesi. Il probe e' iniettabile via cfg.vlVersionProbe perche' i test non
// dipendano da un vl vero: torna l'output GREZZO di --version (o null quando
// il binario non risponde), il parse vive qui, cosi' il contratto del seam e'
// una stringa, non una versione parsata.
function vlBinaryVersionOutput(binary, cfg) {
  const probe = cfg && typeof cfg.vlVersionProbe === 'function' ? cfg.vlVersionProbe : null;
  if (probe) {
    const out = probe(binary);
    return out === null || out === undefined ? null : String(out);
  }
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 3000 });
  if (r.error || r.status !== 0) return null;
  return `${r.stdout || ''}${r.stderr || ''}`;
}

// Gate del ramo vl: la append surface esiste solo dalla VL_SYSTEM_APPEND_MIN.
// Fallisce CHIUSO e DICHIARATO: una versione non determinabile non promette
// niente (niente env), ma la cella parte e il motivo sale con
// vlPromptDegraded — mai in silenzio, che e' il difetto che questo gate chiude.
function vlSystemAppendGate(binary, cfg) {
  const out = vlBinaryVersionOutput(binary, cfg);
  if (out === null) return { ok: false, reason: `versione di vl non determinabile (${binary} --version non risponde) — prompt di cella non consegnato` };
  const m = out.match(/\bvl\s+(\d+)\.(\d+)\.(\d+)/i);
  if (!m) return { ok: false, reason: `versione di vl non riconosciuta da "${String(out).trim().slice(0, 60)}" — prompt di cella non consegnato` };
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i += 1) {
    if (v[i] !== VL_SYSTEM_APPEND_MIN[i]) {
      return v[i] > VL_SYSTEM_APPEND_MIN[i]
        ? { ok: true }
        : { ok: false, reason: `vl ${v.join('.')} < ${VL_SYSTEM_APPEND_MIN.join('.')}: VL_SYSTEM_APPEND_FILE ignorata dal runtime — prompt di cella non consegnato` };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// VL engine fields (vlBinary / vlProfile / vlConfigFile / effort) — the launch
// side of the contract shaped in normalizeManagedSpec. Everything here runs on
// the EXECUTOR node inside resolveManagedEngine: paths are node-local and are
// never computed from a federated viewer.
// ---------------------------------------------------------------------------

// First vl runtime version that reads the VL_EFFORT capability. Until that
// release ships, the gate below refuses an engine that declares `effort` with
// a DECLARED error instead of ignoring the request:
// a cell that silently runs at the wrong effort is worse than one that says
// why it will not start. Align this constant with the real release.
const VL_EFFORT_MIN = [0, 5, 0];

// Field-compare version parse shared by the vl gates: '0.10.0' > '0.5.0'.
function vlVersionFromOutput(out) {
  const m = String(out).match(/\bvl\s+(\d+)\.(\d+)\.(\d+)/i);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function vlVersionAtLeast(v, minimum) {
  for (let i = 0; i < 3; i += 1) {
    if (v[i] !== minimum[i]) return v[i] > minimum[i];
  }
  return true;
}

// Effort gate: the chosen binary must advertise a runtime that reads
// VL_EFFORT. Same shape as vlSystemAppendGate (probe + declared refusal), and
// it receives the SAME binary that will be spawned.
function vlEffortGate(binary, cfg) {
  const out = vlBinaryVersionOutput(binary, cfg);
  if (out === null) return { ok: false, reason: `versione di vl non determinabile (${binary} --version non risponde) — effort richiesto ma non promettibile` };
  const v = vlVersionFromOutput(out);
  if (!v) return { ok: false, reason: `versione di vl non riconosciuta da "${String(out).trim().slice(0, 60)}" — effort richiesto ma non promettibile` };
  if (!vlVersionAtLeast(v, VL_EFFORT_MIN)) {
    return { ok: false, reason: `vl ${v.join('.')} < ${VL_EFFORT_MIN.join('.')}: VL_EFFORT non letta dal runtime — effort rifiutato invece di essere ignorato` };
  }
  return { ok: true };
}

// The environment a probe of the vl binary sees: what the cell would see, minus
// the three variables that decide WHAT is chosen (a partial pair of them would
// make `vl models` refuse instead of list). Only strings are passed on.
function vlProbeEnv(composed, cfg) {
  const base = (cfg && cfg.env) || process.env || {};
  const out = {};
  for (const [name, value] of Object.entries({ ...base, ...composed })) {
    if (typeof value === 'string') out[name] = value;
  }
  delete out.VL_MODEL; delete out.VL_PROVIDER; delete out.VL_BASE_URL;
  return out;
}

// What the editors list for a `vl.native` engine: the profiles of the node that
// runs it, read from the binary that will run (see vl-profiles.js). Only an
// engine that uses the operator's own catalog is listed here; with a declared
// `vlConfigFile` or a fixed `vlProfile` the cell's catalog is only known at
// launch, where the same inventory is checked against the real environment.
// The environment is the service's plus the names the engine passes through
// (resolved by name, best effort: a missing one is simply absent here and
// refused at launch as before).
function describeVlProfiles(spec, binary, binaryError, cfg, home) {
  if (binaryError || !binary) {
    return { state: 'unavailable', reason: binaryError || 'binario vl non trovato', options: [] };
  }
  if (spec.vlConfigFile || spec.vlProfile) {
    return {
      state: 'unsupported',
      reason: spec.vlProfile
        ? 'profilo fisso (vlProfile): il modello non passa dall\'elenco dei profili; al lancio si verifica solo che il profilo esista nel catalogo'
        : 'catalogo dichiarato (vlConfigFile): l\'elenco non si legge qui; al lancio la scelta si verifica contro il catalogo copiato nella cella',
      options: [],
    };
  }
  const composed = {};
  if (Array.isArray(spec.envPassthrough) && spec.envPassthrough.length) {
    const sources = credentialSources(cfg, home);
    for (const name of spec.envPassthrough) {
      if (VL_OWNED_ENV.has(name) || VL_CELL_DIR_ENV.has(name)) continue;
      const value = sources.runtime[name] || sources.local[name] || sources.shell[name]
        || sources.keys[name] || sources.legacy[name];
      if (value) composed[name] = value;
    }
  }
  return vlProfiles.describeProfiles(binary, vlProbeEnv(composed, cfg), cfg);
}

// Preflight and capability gate of the model chosen for a `vl.native` cell.
//
//   - the binary that will run declares capabilities.model_selector = "profile":
//     the value goes in VL_MODEL, but only after the node's inventory (the same
//     binary, the same environment) holds it unambiguously: a profile id, or the
//     model of exactly one profile. An unknown or ambiguous value refuses the
//     launch; an inventory that does not validate refuses it too (the choice
//     cannot be checked, so it is not made).
//   - the binary does not declare it (old vl, or `vl status` does not answer): a
//     profile name never goes in VL_MODEL, where it would be read as a model id.
//     If the value names a profile of the cell's catalog the launch uses the
//     bridge `-p <profile>` with VL_MODEL absent; otherwise the raw model travels
//     as it always did.
function vlSelectorLaunch(value, { binary, env, cfg, catalogText }) {
  const probeEnv = vlProbeEnv(env, cfg);
  const capability = vlProfiles.probeSelectorCapability(binary, probeEnv, cfg);
  if (capability.selector !== vlProfiles.CAPABILITY_PROFILE) {
    const declared = catalogText ? vlCatalogProfileSet(catalogText) : null;
    if (declared && declared.ok && declared.profiles.has(value)) {
      return { ok: true, bridgeProfile: value, diagnostic: { mode: 'bridge', profile: value, key: 'unknown' } };
    }
    return { ok: true, bridgeProfile: '', diagnostic: { mode: 'raw', profile: '', key: 'unknown' } };
  }
  const read = vlProfiles.readInventory(binary, probeEnv, cfg);
  if (!read.ok) {
    return { ok: false, reason: `inventario dei profili di vl non utilizzabile (${read.reason}) — avvio rifiutato: la scelta del modello non si puo' verificare` };
  }
  const verdict = vlProfiles.resolveSelector(read.inventory, value);
  if (!verdict.ok) return { ok: false, reason: `${verdict.reason} — avvio rifiutato invece di partire su un modello che il nodo non risolve` };
  const chosen = read.inventory.profiles.find((p) => p.id === verdict.profile);
  return { ok: true, bridgeProfile: '', diagnostic: { mode: 'profile', profile: verdict.profile, by: verdict.by, key: chosen ? chosen.key : 'unknown' } };
}

// Absolute-path validation for vlBinary: no PATH fallback, ever. The resolved
// (realpath) binary is returned so probe and spawn interrogate/exec the same
// file even through symlinks — the gate must never ask a different executable
// than the one the supervisor spawns.

function resolveVlBinary(declared) {
  try {
    const resolved = fs.realpathSync(declared);
    const st = fs.statSync(resolved);
    if (!st.isFile()) return { ok: false, reason: `vlBinary non e' un file regolare: ${declared}` };
    const executable = (st.mode & 0o111) !== 0;
    if (!executable) return { ok: false, reason: `vlBinary non eseguibile: ${declared}` };
    return { ok: true, resolved };
  } catch (e) {
    return { ok: false, reason: `vlBinary non raggiungibile (${e.code || e.message}): ${declared} — nessun ripiego sul PATH` };
  }
}

// Per-cell VL identity directory. Key = stable owner instanceId + cellId,
// encoded as <slug>-<hash>: the slug keeps paths readable, the 10-hex hash of
// `owner\0cell` makes collisions impossible — same cellId under two owners
// lands in different directories, and two ids that slug to the same string
// stay distinct. Independent of engine, model, display name, tmux session and
// PID: a cell keeps its paths across restarts and engine switches.
//
// The name is <slug>-<hash> only while the control socket that vl opens
// under the directory (crates/vl-core/src/layout.rs: <root>/server/.vl/
// control.sock) fits the platform's sun_path. Past that bound it is <hash>
// alone: on Termux, /data/data/com.termux/files/home gives 113 bytes with
// the slug `research` and 104 without, and vl refuses the socket from 108.
// The slug never carried uniqueness — the hash already covers owner and full
// id — so dropping it cannot merge two cells. The choice is a pure function
// of home, cell and platform: what exists on disk never decides it, and a
// directory left under the longer name is neither moved nor deleted.
const VL_SOCKET_SOTTO_BASE = path.join('state', 'vl', 'host-v1', 'server', '.vl', 'control.sock');

function vlCellNameParts(ownerInstanceId, cellId) {
  const owner = typeof ownerInstanceId === 'string' && ownerInstanceId ? ownerInstanceId : 'local';
  const id = typeof cellId === 'string' ? cellId : '';
  if (!id || id === '.' || id === '..' || id.includes('/')) throw new Error('unsafe vl cell id');
  const slug = id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'cell';
  const hash = crypto.createHash('sha256').update(`${owner}\0${id}`).digest('hex').slice(0, 10);
  return { slug, hash };
}

// Where the cell's control socket fits. `nome` says which directory name is
// used ('slug' = <slug>-<hash>, 'hash' = <hash> alone) and `ok` whether the
// socket under THAT directory fits: the same byte budget the lease socket
// uses (cell-lease-server.js), the longest path vl accepts. `ok` false means
// no name fits; `dir` is then still the deterministic short one, so every
// reader of the cell keeps resolving the same path.
function vlCellSocketFit(home, ownerInstanceId, cellId, deps = {}) {
  const { slug, hash } = vlCellNameParts(ownerInstanceId, cellId);
  const limit = socketPathLimit(deps.platform || process.platform);
  const celle = path.join(home, '.nexuscrew', 'vl-cells');
  const conSlug = path.join(celle, `${slug}-${hash}`);
  const bytesConSlug = Buffer.byteLength(path.join(conSlug, VL_SOCKET_SOTTO_BASE), 'utf8');
  if (bytesConSlug <= limit) {
    return { ok: true, nome: 'slug', dir: conSlug, bytes: bytesConSlug, limit };
  }
  const soloHash = path.join(celle, hash);
  const bytesSoloHash = Buffer.byteLength(path.join(soloHash, VL_SOCKET_SOTTO_BASE), 'utf8');
  return { ok: bytesSoloHash <= limit, nome: 'hash', dir: soloHash, bytes: bytesSoloHash, limit };
}

function vlCellBaseDir(home, ownerInstanceId, cellId, deps = {}) {
  return vlCellSocketFit(home, ownerInstanceId, cellId, deps).dir;
}

// Refusal of the launch BEFORE any effect when the control socket fits under
// no name: vl could never open the host there, and the launch would die
// after the session instead. Null when the launch may go on.
//
// The refusal is unconditional in the daemon: neither the environment nor
// the configuration lifts it. The homes of the suite lie deeper than any
// name fits (39-52 bytes under the official runner, 35 at most for the
// short name) and no real socket is ever opened under them, so the one
// exception is handed in by the test harness itself, with the call below,
// in the test process. Nothing in lib/ makes that call. The directory NAME
// is computed for real in tests too: only the refusal is lifted.
let vlSocketRefusalExceptionForTests = null;

// TESTS ONLY. Hands in the exception to the refusal below and returns the
// one that was in place, so a test can put it back. `exception` takes
// (home, ownerInstanceId, cellId) and answers true for the cells whose
// launch may go on although the socket fits under no name; anything that is
// not a function lifts nothing.
function setVlSocketRefusalExceptionForTestsOnly(exception) {
  const prima = vlSocketRefusalExceptionForTests;
  vlSocketRefusalExceptionForTests = typeof exception === 'function' ? exception : null;
  return prima;
}

function vlCellSocketRefusal(home, ownerInstanceId, cellId) {
  const fit = vlCellSocketFit(home, ownerInstanceId, cellId);
  if (fit.ok) return null;
  if (vlSocketRefusalExceptionForTests !== null
    && vlSocketRefusalExceptionForTests(home, ownerInstanceId, cellId) === true) return null;
  return {
    code: 'VL_SOCKET_PATH_TOO_LONG',
    bytes: fit.bytes,
    limit: fit.limit,
    message: `il socket di controllo vl della cella ${cellId} non entra nel limite della piattaforma nemmeno col nome corto della cartella (${fit.bytes} byte, massimo ${fit.limit}): avvio rifiutato prima di ogni effetto`,
  };
}

// Creates (0700, symlink-rejecting) the per-cell XDG trio and returns the env
// values. The runtime owns one state host per directory: distinct directories
// keep two cells isolated down to the host, not just at the env layer.
// `selected.toml` lives inside the cell's own config tree and is NEVER touched
// by NexusCrew (the cell's private preference).
function ensureVlCellDirs(home, ownerInstanceId, cellId) {
  const base = vlCellBaseDir(home, ownerInstanceId, cellId);
  safePrivateDir(path.join(home, '.nexuscrew'), { create: true });
  safePrivateDir(path.join(home, '.nexuscrew', 'vl-cells'), { create: true });
  safePrivateDir(base, { create: true });
  const state = path.join(base, 'state');
  const data = path.join(base, 'data');
  const config = path.join(base, 'config');
  for (const dir of [state, data, config]) safePrivateDir(dir, { create: true });
  return {
    base,
    env: { XDG_STATE_HOME: state, XDG_DATA_HOME: data, XDG_CONFIG_HOME: config },
    configVlDir: path.join(config, 'vl'),
  };
}

// Profile names declared by a vl config.toml catalog (`[profiles.<name>]`
// tables — crates/vivling/src/config/profile.rs).
//
// The catalog is PARSED as TOML (smol-toml, already a dependency), not
// scanned with a regex: a header with a quoted name (`[profiles."work"]`) or
// a trailing comment (`[profiles.work] # il profilo di lavoro`) is valid
// TOML, and a regex would call those profiles "inexistent" and refuse the
// cell for a catalog that is perfectly valid.
//
// A catalog that is not valid TOML declares NO profile and says why: the
// cell refuses the launch, declared, naming the file — never a guess and
// never a silent start from the defaults.
function vlCatalogProfileSet(text) {
  const names = new Set();
  let doc;
  try {
    doc = toml.parse(String(text));
  } catch (e) {
    return { ok: false, profiles: names, reason: `TOML non valido: ${e && e.message ? e.message : 'errore di parsing'}` };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, profiles: names, reason: 'il documento TOML non e\' un catalogo' };
  }
  const profiles = doc.profiles;
  if (profiles === undefined || profiles === null) return { ok: true, profiles: names, reason: '' };
  if (typeof profiles !== 'object' || Array.isArray(profiles)) {
    return { ok: false, profiles: names, reason: 'la tabella [profiles] non e\' una tabella di profili' };
  }
  for (const [name, value] of Object.entries(profiles)) {
    // Un profilo e' una TABELLA: `[profiles.<nome>]`. Una chiave di altro
    // tipo (stringa, numero, lista) non e' un profilo e non lo si dichiara.
    if (value && typeof value === 'object' && !Array.isArray(value)) names.add(name);
  }
  return { ok: true, profiles: names, reason: '' };
}

// I nomi dei profili dichiarati dal catalogo. Sotto un catalogo malformato
// l'insieme e' vuoto: la cella non parte (vedi vlCatalogProfileSet).
function vlCatalogProfiles(text) {
  return vlCatalogProfileSet(text).profiles;
}

// Atomic copy (tmp + fsync + rename, mode 0600) of the engine-declared profile
// catalog into the cell's private XDG_CONFIG_HOME/vl/config.toml. Written at
// EVERY launch so the catalog follows the engine; secrets are never copied
// because the catalog is the engine's declared vlConfigFile and vl reads keys
// by NAME from the environment. `selected.toml` is never created nor touched.
//
// `text` is the ALREADY VALIDATED content of the source: the caller reads and
// parses it first, and the copy writes exactly those bytes. Reading the file
// again here would leave a window in which the source changes between the
// check and the write — the cell would run a catalog nobody validated.
function writeVlCellCatalog(configVlDir, sourcePath, text) {
  let source = text;
  if (source === undefined) {
    try { source = fs.readFileSync(sourcePath, 'utf8'); } catch (e) {
      throw new Error(`catalogo profili vl non leggibile (${sourcePath}): ${e.code || e.message}`);
    }
  }
  if (typeof source !== 'string') {
    throw new Error(`catalogo profili vl non leggibile (${sourcePath}): contenuto non testuale`);
  }
  safePrivateDir(configVlDir, { create: true });
  const target = path.join(configVlDir, 'config.toml');
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error('refusing symlink vl catalog target');
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const tmp = path.join(configVlDir, `.config.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, source);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, target);
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
  return { target, source };
}

// Il tipo di un file che NON e' un catalogo leggibile. Serve a dichiarare
// il rifiuto con il nome del tipo, non con un codice generico.
function vlCatalogSourceType(st) {
  if (st.isFIFO()) return 'FIFO';
  if (st.isSocket()) return 'socket';
  if (st.isBlockDevice()) return 'device a blocchi';
  if (st.isCharacterDevice()) return 'device a caratteri';
  if (st.isDirectory()) return 'directory';
  return 'file non regolare';
}

// Le identita' (dev+inode) dell'overlay GENERATO con cui la sorgente viene
// confrontata: l'overlay cosi' com'e', e l'overlay risolto (se al posto del
// file generato c'e' un link simbolico). Il confronto e' su dev+inode, quindi
// copre il percorso diretto, un hard link e un symlink.
function vlOverlayIdentities(configVlDir) {
  const target = path.join(configVlDir, 'config.toml');
  const ids = [];
  for (const modo of ['lstatSync', 'statSync']) {
    let st;
    try { st = fs[modo](target); } catch (_) { continue; }
    ids.push({ dev: st.dev, ino: st.ino });
  }
  return ids;
}

// Legge e VERIFICA la sorgente del catalogo, una volta sola.
//
//  * REGOLARE: la sorgente deve essere un file regolare. FIFO, socket,
//    device e directory sono rifiutati dichiarati, e il rifiuto avviene
//    PRIMA di qualsiasi lettura: aprire una FIFO in lettura blocca il
//    thread Node finche' non arriva uno scrittore, e la verifica non deve
//    mai diventare un'attesa.
//  * ESTERNA ALL'OVERLAY: la sorgente non puo' essere l'overlay generato
//    della cella ne' un suo alias. Il confronto e' su dev+inode, quindi
//    copre il percorso diretto, un hard link e un symlink (risolto prima
//    del confronto): copiare l'overlay su se stesso non e' una sorgente,
//    e' un autoriferimento.
//  * STESSI BYTES: i byte letti sono quelli verificati con fstat sul
//    descriptor, e sono gli stessi che il chiamante copia nella cella. Se
//    il file cambia tra la verifica e la lettura, il lancio e' rifiutato.
//
// Il risultato e' {ok:true, text} oppure {ok:false, reason} con un rifiuto
// dichiarato: niente catalogo precedente, niente default implicito.
function readVlCatalogSource(sourcePath, configVlDir) {
  const nonLegibile = (e) => ({
    ok: false,
    reason: `catalogo vl non leggibile (${sourcePath}): ${(e && (e.code || e.message)) || 'errore sconosciuto'} — avvio rifiutato invece di partire senza catalogo`,
  });
  // Il path risolto: un symlink verso un catalogo esterno resta una
  // sorgente valida, un symlink verso l'overlay diventa l'overlay.
  let resolved;
  try {
    resolved = fs.realpathSync(sourcePath);
  } catch (e) {
    return nonLegibile(e);
  }
  let st;
  try {
    st = fs.statSync(resolved);
  } catch (e) {
    return nonLegibile(e);
  }
  if (!st.isFile()) {
    return {
      ok: false,
      reason: `catalogo vl non regolare (${sourcePath}): ${vlCatalogSourceType(st)} — avvio rifiutato invece di leggere una sorgente non regolare`,
    };
  }
  const overlay = vlOverlayIdentities(configVlDir);
  const overlayReason = `catalogo vl non esterno alla cella (${sourcePath}): è l'overlay generato o un suo alias — avvio rifiutato invece di copiare la sorgente su sé stessa`;
  if (overlay.some((id) => id.dev === st.dev && id.ino === st.ino)) {
    return { ok: false, reason: overlayReason };
  }
  let fd;
  try {
    // O_NOFOLLOW: il path e' gia' risolto, non c'e' nessun link da seguire.
    // O_NONBLOCK: se il file e' stato sostituito da una FIFO, l'apertura
    // non si blocca e fstat lo smaschera.
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch (e) {
    return nonLegibile(e);
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      return {
        ok: false,
        reason: `catalogo vl non regolare (${sourcePath}): ${vlCatalogSourceType(fst)} — avvio rifiutato invece di leggere una sorgente non regolare`,
      };
    }
    if (fst.dev !== st.dev || fst.ino !== st.ino) {
      return {
        ok: false,
        reason: `catalogo vl cambiato durante la verifica (${sourcePath}) — avvio rifiutato invece di partire da una sorgente non verificata`,
      };
    }
    if (overlay.some((id) => id.dev === fst.dev && id.ino === fst.ino)) {
      return { ok: false, reason: overlayReason };
    }
    const text = fs.readFileSync(fd, 'utf8');
    const after = fs.fstatSync(fd);
    if (after.dev !== fst.dev || after.ino !== fst.ino || after.size !== fst.size || after.mtimeMs !== fst.mtimeMs) {
      return {
        ok: false,
        reason: `catalogo vl modificato durante la lettura (${sourcePath}) — avvio rifiutato invece di partire da byte non verificati`,
      };
    }
    return { ok: true, text };
  } catch (e) {
    return nonLegibile(e);
  } finally {
    try { fs.closeSync(fd); } catch (_) { /* il descriptor puo' essere gia' chiuso */ }
  }
}

// La sorgente del catalogo di un engine vl, e il posto in cui si legge.
//
//  1. `vlConfigFile` dichiarato dall'engine: la fonte esplicita.
//  2. `vl.native` SENZA quel campo: il catalogo dell'OPERATORE sul nodo
//     esecutore. Si risolve dall'XDG_CONFIG_HOME ORIGINARIO del servizio —
//     quello di chi ha avviato NexusCrew, non quello che la cella si vede
//     assegnare un secondo dopo — con fallback su HOME/.config/vl/config.toml.
//     E' il modo in cui la promessa "usa la tua configurazione" resta vera
//     quando l'engine non dichiara un percorso: la configurazione
//     dell'operatore e' la sorgente, non un overlay dimenticato.
//  3. qualsiasi altro engine vl: nessuna sorgente. Il suo provider e'
//     esplicito nelle credenziali, quindi non c'e' un default da ereditare —
//     ma un catalogo vecchio sarebbe comunque un'eredit' invisibile.
function vlOperatorCatalogPath(cfg, home) {
  const serviceEnv = (cfg && cfg.env) || process.env || {};
  const declared = typeof serviceEnv.XDG_CONFIG_HOME === 'string' ? serviceEnv.XDG_CONFIG_HOME.trim() : '';
  const base = declared || path.join(home, '.config');
  return path.join(base, 'vl', 'config.toml');
}

// Rimuove l'overlay GENERATO: solo `config.toml` nella directory vl della
// cella. `selected.toml` — la preferenza privata della cella — non e' mai
// toccato, e nessun altro file della directory viene coinvolto.
//
// Un symlink al posto dell'overlay non viene rimosso: non e' un file che
// NexusCrew ha scritto, e toglierlo sarebbe mettere le mani su qualcosa che
// non e' nostro. Il lancio che lo trova rifiuta, dichiarato.
function removeVlCellCatalog(configVlDir) {
  const target = path.join(configVlDir, 'config.toml');
  let st;
  try { st = fs.lstatSync(target); } catch (e) {
    if (e.code === 'ENOENT') return { removed: false };
    throw new Error(`overlay vl non ispezionabile (${target}): ${e.code || e.message}`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`overlay vl generato non e' un file regolare (symlink: ${target})`);
  }
  try { fs.unlinkSync(target); } catch (e) {
    throw new Error(`overlay vl non rimuovibile (${target}): ${e.code || e.message}`);
  }
  return { removed: true };
}

// Rimozione best-effort: usata sui percorsi di rifiuto, dove il lancio e'
// gia' negato e l'errore che conta e' quello del catalogo, non quello della
// pulizia. Se la rimozione fallisce, l'overlay resta — ma nessun lancio
// parte con quel catalogo, quindi non e' un catalogo in uso.
function removeVlCellCatalogQuietly(configVlDir) {
  try { return removeVlCellCatalog(configVlDir); } catch (_) { return { removed: false }; }
}

// `declaredModels` NON viene da `spec` (in produzione quel campo non
// esiste mai; i descrittori sono
// proprieta' della definizione dell'ENGINE (`d.models` del documento), non del
// profilo managed della cella — due soggetti diversi. Il chiamante
// (resolveManagedEngine) li ricava con declaredModelsFor(extraModels,
// profile.id) e li passa qui espliciti, cosi' questa funzione non finge mai
// che `spec` porti qualcosa che semanticamente non gli appartiene.
// Deriva model_catalog_json e model_context_window dal descrittore, così Codex-VL
// non ricade sul fallback 272K (-73% finestra) con parallel tool call assenti.
// Se non ci sono descrittori dichiarati -> null (comportamento invariato,
// NESSUNA regressione per chi non li usa). NON consacra
// ~/.codex/custom_provider_model_catalog.json: era una patch locale di una
// singola installazione, non un contratto; il catalog è generato dai descrittori dichiarati
// in fleet.json. I valori enum/default rispecchiano i cataloghi spediti
// (validati dal test fleet-catalog-schema).
// Prototype-less map so keys like "constructor" or "__proto__" never resolve to
// Object.prototype properties (which JSON.stringify would omit, breaking codex).
const EFFORT_DESCRIPTIONS = Object.freeze(Object.assign(Object.create(null), {
  none: 'No reasoning',
  minimal: 'Minimal reasoning depth',
  low: 'Fast responses with lighter reasoning',
  medium: 'Balanced reasoning depth',
  high: 'Greater reasoning depth for complex problems',
  xhigh: 'Extra high reasoning depth for complex problems',
  max: 'Maximum reasoning depth',
  ultra: 'Ultra reasoning depth',
  persistent: 'Persistent reasoning depth',
}));

function effortDescription(effort) {
  return Object.prototype.hasOwnProperty.call(EFFORT_DESCRIPTIONS, effort)
    ? EFFORT_DESCRIPTIONS[effort]
    : 'Custom reasoning level';
}

function customCatalogFor(spec, model, declaredModels, home) {
  const models = Array.isArray(declaredModels) ? declaredModels : [];
  if (!models.length) return null;
  const entry = models.find((m) => m && m.id === model) || models[0];
  const cat = {
    models: models.map((m) => {
      const reasoning = m.reasoning === true;
      const declaredEfforts = Array.isArray(m.effortLevels) && m.effortLevels.length ? m.effortLevels : null;
      const fallbackDefault = reasoning ? 'high' : 'medium';
      const defaultEffort = declaredEfforts
        ? (typeof m.defaultEffortLevel === 'string' && declaredEfforts.includes(m.defaultEffortLevel)
          ? m.defaultEffortLevel
          : (declaredEfforts.includes(fallbackDefault) ? fallbackDefault : declaredEfforts[0]))
        : fallbackDefault;
      const supportedEfforts = declaredEfforts
        ? declaredEfforts.map((effort) => ({ effort, description: effortDescription(effort) }))
        : (reasoning
          ? [{ effort: 'low', description: EFFORT_DESCRIPTIONS.low },
            { effort: 'high', description: EFFORT_DESCRIPTIONS.high },
            { effort: 'max', description: EFFORT_DESCRIPTIONS.max }]
          : [{ effort: 'low', description: EFFORT_DESCRIPTIONS.low },
            { effort: 'medium', description: EFFORT_DESCRIPTIONS.medium },
            { effort: 'high', description: EFFORT_DESCRIPTIONS.high }]);
      return {
        slug: m.id,
        display_name: m.label || m.id,
        description: m.label || m.id,
        default_reasoning_level: defaultEffort,
        supported_reasoning_levels: supportedEfforts,
        input_modalities: Array.isArray(m.input) ? m.input : (m.vision === true ? ['text', 'image'] : ['text']),
        supports_parallel_tool_calls: m.supportsParallelToolCalls === true,
        shell_type: 'default',
        visibility: 'list',
        supported_in_api: true,
        priority: 50,
        availability_nux: null,
        upgrade: null,
        base_instructions: '',
        supports_reasoning_summaries: true,
        default_reasoning_summary: 'none',
        support_verbosity: false,
        default_verbosity: null,
        apply_patch_tool_type: null,
        web_search_tool_type: 'text',
        truncation_policy: { mode: 'tokens', limit: m.maxTokens || m.contextWindow || 128000 },
        supports_image_detail_original: false,
        context_window: m.contextWindow || 128000,
        effective_context_window_percent: 95,
        ...(Number.isSafeInteger(m.autoCompactTokenLimit) && m.autoCompactTokenLimit > 0
          ? { auto_compact_token_limit: m.autoCompactTokenLimit } : {}),
        experimental_supported_tools: [],
        supports_search_tool: false,
      };
    }),
  };
  const dir = path.join(home, '.nexuscrew', 'custom-catalogs');
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('unsafe custom catalog directory');
  } catch (e) {
    if (e.code === 'ENOENT') fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    else throw e;
  }
  fs.chmodSync(dir, 0o700);
  // Nome generico per engine gestito: i custom hanno providerId proprio, gli
  // altri usano client.provider cosi' QUALSIASI engine che dichiara modelli
  // ottiene il suo catalogo senza casi speciali per provider.
  const catalogId = spec.providerId || `${spec.client}.${spec.provider}`;
  const target = path.join(dir, `${catalogId}.json`);
  const tmp = path.join(dir, `.${catalogId}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(cat), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
  return { catalogPath: target, contextWindow: entry.contextWindow || 128000 };
}

// Only this runtime version has a verified embedded MCP contract here. The
// option is also probed on the resolved launch path: npm Node shims on Termux
// must not accidentally interrogate a different executable through PATH.
const CODEX_DAEMON_MIN_VERSION = '0.131.0-alpha.12';
const CODEX_PROBE_TIMEOUT_MS = 10000;
const codexCapabilityCache = new Map();
const CODEX_MCP_CONTEXT_ENV = ['MCP_DEVICE', 'NEXUSCREW_MCP_SESSION', 'TMUX', 'TMUX_PANE'];
function codexEmbeddedGate(binary, cfg, client) {
  const { spawnSync } = require('node:child_process');
  const { compareVersions, parseVersion } = require('../update/core.js');
  const pkg = client === 'codex-vl' ? '@mmmbuto/codex-vl' : '@openai/codex';
  const minimum = client === 'codex-vl' ? '0.156.1-vl.1' : '0.156.0';
  const unsupported = { ok: false, reason: `Codex embedded identity isolation is unsupported: runtime capability could not be verified. Update ${pkg} to ${minimum} or later (npm install -g ${pkg}@latest); the launched binary must return a readable --version and advertise --no-daemon in --help.` };
  let resolved, stat;
  try { resolved = fs.realpathSync(binary); stat = fs.statSync(resolved); } catch (_) { return unsupported; }
  const cacheKey = `${client}:${resolved}`;
  const cached = codexCapabilityCache.get(cacheKey);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.result;
  const remember = result => {
    codexCapabilityCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, result });
    return result;
  };
  const explicitNode = needsExplicitNode(binary, cfg.platform || process.platform, cfg.env || process.env);
  const command = explicitNode ? cfg.nodeExecPath || process.execPath : binary;
  const probe = flag => {
    const result = spawnSync(command, [...(explicitNode ? [binary] : []), flag], {
      encoding: 'utf8', timeout: CODEX_PROBE_TIMEOUT_MS, maxBuffer: 256 * 1024,
    });
    return result.error || result.status !== 0 ? null : `${result.stdout || ''}${result.stderr || ''}`;
  };
  const version = probe('--version')?.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?=\s|$)/)?.[1];
  if (!version || !parseVersion(version)) return unsupported;
  if (compareVersions(version, CODEX_DAEMON_MIN_VERSION) < 0) return remember({ ok: true, embedded: false });
  const help = probe('--help');
  if (help === null) return unsupported;
  if (!/(?:^|\s)--no-daemon(?:\s|$)/.test(help)) return remember(unsupported);
  return remember({ ok: true, embedded: true });
}

function resolveManagedEngine(engine, cell, cfg = {}) {
  // `extraModels` DEVE arrivare fin qui. Threadarlo al chiamante e alla vista
  // non basta: la normalizzazione che decide se la cella PARTE e' questa, e
  // senza l'elenco dichiarato un modello legittimo diventa «invalid managed
  // profile» — cioe' una cella che non si avvia per una ragione invisibile.
  // In passato vista e boot divergevano: la vista diceva di si',
  // il boot diceva di no, e nessun test guardava il boot.
  const spec = normalizeManagedSpec(engine.managed, { extraModels: cfg.extraModels || null, engineId: engine.id });
  const info = describeManaged(spec, cfg);
  if (!spec || !info.configured) {
    // Campi qwen ritirati nel documento di partenza (resolver chiamato con un
    // oggetto in memoria): il motivo NOMINA il campo, non lascia l'anonimo
    // «invalid managed profile» — e il rifiuto e' gia' avvenuto nel normalize,
    // senza probe del binario dichiarato, senza spawn, senza ripiego sul PATH.
    const ritirati = engine && engine.managed && typeof engine.managed === 'object' && !Array.isArray(engine.managed)
      ? QWEN_RETIRED_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(engine.managed, k)) : [];
    if (ritirati.length) {
      return {
        ok: false, info,
        reason: `the fields ${ritirati.join(', ')} are no longer supported (0.9.83: Qwen 0.x only) — remove them from the definition; the client qualifies only stable 0.x releases (>= 0.27.2) found on PATH`,
      };
    }
    return { ok: false, reason: info.reason, info };
  }
  const home = cfg.home || require('node:os').homedir();
  const profile = profileFor(spec.client, spec.provider, spec.credentialProfile || '');
  // I descrittori dichiarati per QUESTO profilo (client.provider — la
  // stessa chiave che declaredFor usa dentro normalizeManagedSpec per
  // validare gli id). Vengono dalla definizione dell'ENGINE (extraModels),
  // MAI da spec: e' il ponte che customCatalogFor/writePiProviderExtension
  // (rami custom) usano per emettere catalogo e finestra di contesto.
  // Prima i modelli dichiarati per QUESTO engine (per un custom e' la
  // chiave che conta: 'codex-vl.custom' e' condivisa), poi il fallback profilo.
  const declaredModels = declaredModelsFor(cfg.extraModels, profile.id, engine.id);
  const cred = credential(profile, spec, cfg, home);
  // L'override PER-CELLA va canonicalizzato come lo spec: `normalizeManagedSpec`
  // applica l'alias a `spec.model`, ma `cell.model` lo scavalca DOPO e senza
  // passare di li'. Senza questo, un nome legacy per-cella finisce in argv e in
  // env, e i rami di trattamento (che confrontano il nome nuovo) non scattano:
  // la cella parte, sembra a posto, e gira con i parametri sbagliati.
  const env = {}; const args = [];
  const chosenModel = cell?.model || spec.model;
  const model = opaqueVlSelector(spec.client, spec.provider, spec.vlProfile) ? chosenModel : canonicalModel(chosenModel);
  // Identita' della cella protetta (solo codex-vl, l'unico client con un
  // REQUIRED). La DECISIONE sul canale nasce qui, dove nasce il valore di
  // CODEX_APP_SERVER_IDENTITY_REQUIRED, e viaggia col payload: se la derivasse
  // il supervisore (cell-exec aggiungeva sempre fd 3:4) i due potevano
  // divergere. Divergono, e una cella standalone muore sull'handshake.
  let identityChannel = null;
  let identityAuthorityUnavailable = '';
  // Why the vl per-cell prompt was NOT composed (runtime version that cannot
  // hold it, or a file that cannot be written safely).
  // Empty string = delivered. Surfaces with the engine resolved as vlPromptDegraded.
  let vlPromptDegraded = '';
  // vl profile mode: env names that must NOT reach the child even when they
  // come back through envPassthrough or ambient inheritance. The profile owns
  // provider/base (always) and model/effort (when NC has no explicit choice);
  // key names like VL_API_KEY are deliberately NOT in this list.
  let vlNeutralize = [];
  // The model value of a `vl.native` cell with no fixed profile, kept off the
  // environment until the capability of the real binary is known.
  let vlSelector = '';
  // The cell's profile catalog (text) as copied at launch; null when none.
  let vlCatalogSource = null;
  // qwen: il primo turno e' gia' in argv in forma '--prompt-interactive='
  // (prompt che inizia con '-'): la coda generica non deve aggiungerlo di nuovo.
  let promptHandledInline = false;
  // Il trio XDG per cella (client vl): lo compone il ramo vl sotto e resta
  // l'assegnazione FINALE, cioe' quella che vince sul passthrough. Tenuto
  // qui fuori dal ramo perche' la protezione dell'assegnazione avviene DOPO
  // il loop di passthrough, che gira piu' avanti.
  let vlCellEnv = null;
  // I due profili Claude con configurazione privata: perdono gli MCP del file
  // principale e vanno ricollegati (vedi `sharedMcpArgs`).
  let privateProfile = false;
  // Directory di sessione degli hook di attivita': il launcher ci scrive la
  // generazione corrente. Null quando gli hook non sono iniettabili.
  let activityDir = null;
  // Effective permission policy: override PER-CELL PER-ENGINE (remembered) vince sul
  // default dell'engine. Mai si mutationa engine.managed.permissionPolicy (globale).
  // Pi resta sempre 'standard' (lo spec normalized rifiuta gia' unsafe per pi).
  const engineId = engine && typeof engine.id === 'string' ? engine.id : '';
  const override = cell && cell.permissionPolicies && Object.prototype.hasOwnProperty.call(cell.permissionPolicies, engineId)
    ? cell.permissionPolicies[engineId] : null;
  let effectivePolicy = (override === 'standard' || override === 'unsafe') ? override : spec.permissionPolicy;
  // Pi resta sempre 'standard': normalizeManagedSpec rifiuta gia' unsafe nello spec
  // dell'engine, ma l'override PER-CELL bypasserebbe quel check -> clamp esplicito.
  if (spec.client === 'pi' || spec.client === 'shell' || spec.client === 'vl') effectivePolicy = 'standard';
  info.permissionPolicy = effectivePolicy;
  if (effectivePolicy === 'unsafe') {
    if (spec.client === 'claude' || spec.client === 'agy') args.push('--dangerously-skip-permissions');
    if (spec.client === 'codex' || spec.client === 'codex-vl') args.push('--dangerously-bypass-approvals-and-sandbox');
    // Grok Build: unsafe -> --always-approve (flag reale di `grok`, "Auto-approve
    // all tool executions"; verificato su `grok --help`).
    if (spec.client === 'grok') args.push('--always-approve');
    // Kimi Code CLI: unsafe mappa su --yolo (auto-approva le chiamate tool
    // ordinarie ma l'agente puo' ancora fare domande). --auto (fully
    // autonomous, nessuna domanda) NON e' mappato: il contratto NexusCrew
    // distingue solo standard/unsafe e il default resta interattivo.
    if (spec.client === 'kimi') args.push('--yolo');
    // OpenCode: unsafe -> --auto (flag reale di `opencode --help` 1.18.33:
    // «auto-approve permissions that are not explicitly denied (dangerous!)»).
    if (spec.client === 'opencode') args.push('--auto');
  }
  let shellOneShot = false;
  if (spec.client === 'shell') {
    const raw = cell?.commands && typeof cell.commands[engineId] === 'string'
      ? cell.commands[engineId] : '';
    shellOneShot = raw.trim().length > 0;
    if (shellOneShot) args.push(...shellConfiguredCommandArgs(info.binary, raw));
    else args.push(...shellLoginArgs(info.binary));
  } else if (spec.client === 'claude') {
    if (spec.provider === 'native') {
      if (engine.rc !== false) args.push('--remote-control', `Cloud_${cell.id}`);
    } else if (profile.providerEnv) {
      Object.assign(env, profile.providerEnv);
    } else if (spec.provider === 'openrouter') {
      Object.assign(env, {
        ANTHROPIC_BASE_URL: profile.endpoint, ANTHROPIC_AUTH_TOKEN: cred.value, ANTHROPIC_API_KEY: '',
        ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: model, API_TIMEOUT_MS: '3000000',
      });
    } else if (spec.provider === 'kimi-code') {
      privateProfile = true;
      const contextWindow = model === 'k3[1m]' ? '1048576' : '262144';
      Object.assign(env, {
        CLAUDE_CONFIG_DIR: ensureKimiClaudeConfig(home),
        ANTHROPIC_BASE_URL: profile.endpoint, ANTHROPIC_API_KEY: cred.value,
        ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_FABLE_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model, CLAUDE_CODE_SUBAGENT_MODEL: model,
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: tettoFinestraCompattazione(contextWindow),
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: contextWindow,
        API_TIMEOUT_MS: '3000000',
      });
      // Effort massimo di default dove il modello lo sfrutta davvero. Per
      // GLM-5.3 la misura di Z.AI dice che alzando l'effort l'accuratezza sale
      // E i token per task scendono rispetto a 5.2: con una finestra a tempo,
      // spendere di piu' per chiamata rende di piu' per finestra.
      if (model === 'k3' || model === 'k3[1m]' || model.startsWith('glm-5.3')) {
        env.CLAUDE_CODE_EFFORT_LEVEL = 'max';
        env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT = '1';
      }
    } else if (spec.provider === 'opencode-go') {
      // Misurato il 2026-08-11: `POST /v1/messages` con `Authorization: Bearer`
      // risponde `401 AuthError: Missing API key`, con `x-api-key` risponde 200.
      // ANTHROPIC_API_KEY e' cio' che Claude Code manda come `x-api-key`, quindi
      // qui NON si usa la forma a token degli altri gateway.
      //
      Object.assign(env, {
        ANTHROPIC_BASE_URL: profile.endpoint,
        ANTHROPIC_API_KEY: cred.value,
        ANTHROPIC_MODEL: model,
        ANTHROPIC_DEFAULT_FABLE_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: model,
        API_TIMEOUT_MS: '3000000',
      });
      // Il contesto si dichiara solo se il modello e' nella tabella: un id
      // fuori tabella non deve ereditare il numero di un altro modello, e
      // l'assenza fa ricadere il client sul proprio default.
      const opencodeContext = opencodeGoContextFor(model);
      if (opencodeContext) {
        env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(opencodeContext);
        env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(tettoFinestraCompattazione(opencodeContext));
      }
    } else if (spec.provider === 'alibaba-token-plan') {
      privateProfile = true;
      const qwen38 = model === 'qwen3.8-max';
      const aliases = qwen38 ? {
        ANTHROPIC_MODEL: 'qwen3.8-max',
        ANTHROPIC_DEFAULT_FABLE_MODEL: 'qwen3.8-max',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'qwen3.8-max',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'qwen3.8-max',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'qwen3.6-flash',
        CLAUDE_CODE_SUBAGENT_MODEL: 'qwen3.7-max',
      } : {
        ANTHROPIC_MODEL: model,
        ANTHROPIC_DEFAULT_FABLE_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: model,
      };
      Object.assign(env, {
        CLAUDE_CONFIG_DIR: ensureAlibabaClaudeConfig(home),
        ANTHROPIC_BASE_URL: profile.endpoint,
        ANTHROPIC_AUTH_TOKEN: cred.value,
        ANTHROPIC_API_KEY: '',
        ...aliases,
        API_TIMEOUT_MS: '3000000',
      });
      if (qwen38) {
        env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(ALIBABA_TOKEN_PLAN_CONTEXT);
        env.CLAUDE_CODE_EFFORT_LEVEL = 'xhigh';
        env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT = '1';
      }
    } else {
      const endpoint = spec.baseUrl || profile.endpoint;
      const token = profile.auth === 'none' ? 'ollama' : cred.value;
      const contextWindow = ollamaContextFor(model) ?? (spec.provider === 'zai' ? 1000000 : 200000);
      Object.assign(env, {
        ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_API_KEY: '',
        ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: model, API_TIMEOUT_MS: '3000000',
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextWindow),
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(tettoFinestraCompattazione(contextWindow)),
      });
      // Z.AI on Claude Code: tool search off on the models that refuse tool
      // results made only of tool references (ZAI_CLAUDE_TOOL_SEARCH_OFF, above
      // the catalog). An engine that declares ENABLE_TOOL_SEARCH in
      // envPassthrough keeps its own value: the passthrough is resolved after
      // this branch and has the last word.
      const bareModel = String(model || '').replace(/\[1m\]$/, '');
      if (spec.provider === 'zai' && ZAI_CLAUDE_TOOL_SEARCH_OFF.includes(bareModel)) {
        env.ENABLE_TOOL_SEARCH = 'false';
      }
    }
    if (model) args.push('--model', model);
    // In coda di proposito: `--mcp-config` e' variadico e consuma ogni token
    // che non inizi per `-`. Messo qui non ha nulla da inghiottire.
    if (privateProfile) args.push(...sharedMcpArgs(home));
    // Tre strade. LEGACY (niente capabilities, niente profilo): il filtro per
    // NEGAZIONE di oggi, che agisce sui nomi dei tool e lascia le sorgenti
    // dove sono. CELLA DICHIARATA con `mcp` (anche vuoto): allowlist ESCLUSIVA
    // — un file per cella con i soli server concessi (+ il canale operatore,
    // sempre) e `--strict-mcp-config`, che esclude anche cio' che il deny non
    // sa enumerare (plugin, connettori). CHIAVE `mcp` ASSENTE ma cella
    // dichiarata (solo skills/ondemand): comportamento di sempre per QUESTA
    // chiave — l'alias `cell.mcp` resta il filtro per negazione, in linea con
    // l'override sostitutivo per chiave del modello.
    // FAIL-CLOSED: se il file per cella non si scrive la cella NON parte.
    // Partire senza la allowlist esporrebbe l'intera superficie proprio dove
    // l'operatore l'ha ristretta: peggio della legacy, e senza che nessuno
    // l'abbia chiesto.
    const { effectiveCapabilities } = require('./definitions.js');
    const eff = effectiveCapabilities(cell || {}, { capabilityProfiles: cfg.capabilityProfiles || null });
    const attivita = cellActivityHooks(cell, cfg);
    if (attivita) activityDir = attivita.dirSessione;
    if (eff.legacy || eff.declared.mcp === undefined) {
      args.push(...cellSettingsArgs(home, cell, attivita));
    } else {
      let file;
      try {
        const extraFiles = typeof env.CLAUDE_CONFIG_DIR === 'string'
          ? [path.join(env.CLAUDE_CONFIG_DIR, '.claude.json')] : [];
        const defs = collectMcpServerDefs(home, cell?.cwd, extraFiles);
        // Un nome dichiarato che il client non definisce sparisce in silenzio
        // dal file strict: rifiuta qui, prima di scrivere qualsiasi cosa.
        const sconosciute = eff.declared.mcp.filter((n) => !defs.has(n));
        if (sconosciute.length) {
          const motivo = `capability mcp sconosciuta al client: ${sconosciute.join(', ')}`;
          return { ok: false, reason: motivo, mcpCellRefused: motivo, mcpCellRefusedCode: 'CAPABILITY_UNKNOWN_NAME' };
        }
        file = writeCellMcpConfig(String(cell?.id || 'cella'), eff.declared.mcp, home, defs);
      } catch (e) {
        const motivo = `file MCP per cella non scrivibile: ${e.message}`;
        return { ok: false, reason: motivo, mcpCellRefused: motivo };
      }
      args.push('--strict-mcp-config', `--mcp-config=${file}`);
      // Qui il `--settings` NON esisteva: nasce per gli hook e porta SOLO
      // quelli. Nessun `permissions`: in questo ramo la superficie la chiude
      // `--strict-mcp-config` con il file per cella, e aggiungere un deny
      // calcolato per enumerazione cambierebbe cio' che la cella vede — non e'
      // richiesto e non si fa.
      if (attivita) args.push(`--settings=${JSON.stringify({ hooks: attivita.hooks })}`);
    }
  } else if (spec.client === 'codex' || spec.client === 'codex-vl') {
    // Canale di attivita' per le celle codex: gli stessi eventi che le celle
    // Claude pubblicano via `--settings`, qui come hook `-c` con la fiducia che
    // il client pretende (senza, apre un dialogo di revisione e la cella resta
    // ferma su una domanda). Vince SOLO su versioni provate: su ogni altra non
    // si inietta niente e la cella torna «non verificato» come prima — un
    // degrado dichiarato, mai un dialogo che blocca il turno.
    {
      // `attivita` e' dichiarata nel ramo claude e qui non e' in scope: si
      // ricalcola. E' pura e non scrive niente su disco: calcola gli stessi
      // argv (stessa generazione) per il client codex.
      const attivita = cellActivityHooks(cell, cfg);
      // Il gate riceve il binario RISOLTO per questa cella (`info.binary`,
      // lo stesso che finisce in argv a fine funzione), non il nome del
      // client: col nome si interrogherebbe il PATH del processo, che puo'
      // essere un eseguibile DIVERSO da quello che la cella lancera'. La
      // guardia esiste per non far bloccare la cella su un dialogo di
      // revisione, e una guardia che guarda un altro binario da' il via
      // libero sbagliato: e' il caso che deve impedire.
      const piattaforma = gatePiattaforma(cfg);
      const gate = piattaforma.ok ? gateVersione(spec.client, info.binary, cfg) : piattaforma;
      if (!gate.ok) {
        if (typeof cfg.log === 'function') cfg.log(`hook codex non iniettati: ${gate.reason}`);
      } else if (attivita) {
        args.push(...argomentiHookCodex(EVENTI_CODEX,
          (evento) => comandoHook(evento, attivita.script, attivita.dirSessione, attivita.generazione)));
        // Qui si dichiara che QUESTA cella ha un canale di attivita': e' il
        // `dir` che fa viaggiare verso il supervisore il dove e il
        // con-che-generazione dell'evento di uscita (runtime.js) e la
        // scrittura di `activity.gen` da parte di cell-exec, e senza di esso un
        // `Stop` dell'ultimo turno sopravviverebbe al riavvio interno del
        // client.
        activityDir = attivita.dirSessione;
      }
    }
    if (profile.localProvider) args.push('--oss', '--local-provider', profile.localProvider);
    else if (spec.provider === 'openai-api') env.OPENAI_API_KEY = cred.value;
    else if (spec.provider === 'ollama-cloud') {
      env.OPENAI_API_KEY = cred.value;
      args.push(...codexProviderArgs('ollama_cloud', 'Ollama Cloud', profile.endpoint, 'OPENAI_API_KEY'));
      // Ollama Responses rejects the built-in web_search tool before the turn starts.
      args.push('-c', 'web_search="disabled"');
      args.push('-c', 'model_providers.ollama_cloud.stream_idle_timeout_ms=600000', '-c', `model_context_window=${ollamaContextFor(model) ?? 200000}`);
      // Catalogo generato dagli id DICHIARATI DELL'ENGINE: senza entry il
      // client cade sul descrittore fallback (272000 fisso, parallel tools
      // false, nessun reasoning, nessuna modalita' visiva — guasto misurato
      // su glm-5.3-flash, controllo 2026-08-27). Il file
      // utente resta come fallback se la generazione non e' possibile.
      let catalogMeta = null;
      try {
        catalogMeta = customCatalogFor(spec, model, ollamaCloudCatalogModels(), home);
      } catch (_) {
        // Generazione impossibile (es. path occupato da una directory):
        // NON deve far fallire il launch — si ricade sul file utente sotto.
        catalogMeta = null;
      }
      if (catalogMeta) {
        args.push('-c', `model_catalog_json=${JSON.stringify(catalogMeta.catalogPath)}`);
        if (catalogMeta.contextWindow) args.push('-c', `model_context_window=${catalogMeta.contextWindow}`);
      } else {
        const localCatalog = path.join(home, '.codex', 'ollama_cloud_model_catalog.json');
        if (fs.existsSync(localCatalog)) args.push('-c', `model_catalog_json="${localCatalog}"`);
      }
    } else if (spec.provider === 'openrouter') {
      env.OPENROUTER_API_KEY = cred.value;
      const authHelper = path.join(__dirname, 'openrouter-auth-helper.js');
      args.push(...codexCommandAuthProviderArgs('openrouter', 'OpenRouter', profile.endpoint, process.execPath, [authHelper, 'OPENROUTER_API_KEY']));
      args.push('-c', 'model_providers.openrouter.stream_idle_timeout_ms=600000');
      if (model === 'moonshotai/kimi-k3') {
        const localCatalog = path.join(__dirname, 'catalogs', 'openrouter-kimi-k3.json');
        args.push('-c', `model_catalog_json=${JSON.stringify(localCatalog)}`);
        args.push('-c', 'model_context_window=1048576');
      }
    } else if (spec.provider === 'alibaba-token-plan') {
      env.ALIBABA_CODE_API_KEY = cred.value;
      args.push(...codexProviderArgs('alibaba_token_plan', 'Alibaba Token Plan Personal', profile.endpoint, 'ALIBABA_CODE_API_KEY'));
      args.push('-c', 'model_providers.alibaba_token_plan.stream_idle_timeout_ms=600000');
      if (model === 'qwen3.8-max') {
        const localCatalog = path.join(__dirname, 'catalogs', 'alibaba-token-plan-qwen3.8.json');
        args.push('-c', `model_catalog_json=${JSON.stringify(localCatalog)}`);
        args.push('-c', `model_context_window=${ALIBABA_TOKEN_PLAN_CONTEXT}`);
      }
    } else if (spec.provider === 'opencode-go') {
      // Wire Responses nativa: il gateway espone `/v1/responses` e Codex-VL vi
      // aggiunge il path, quindi qui l'endpoint include gia' `/v1`.
      env.OPENCODE_API_KEY = cred.value;
      args.push(...codexProviderArgs('opencode_go', 'OpenCode Go', profile.endpoint, 'OPENCODE_API_KEY'));
      args.push('-c', 'model_providers.opencode_go.stream_idle_timeout_ms=600000');
      // Codex non conosce questi modelli: senza catalogo non ha i metadati di
      // contesto e ricade su un default suo. Il file copre le sole coppie
      // misurate sulla wire Responses; il context window accompagna il modello
      // selezionato ed e' omesso se l'id non e' in tabella.
      const opencodeContext = opencodeGoContextFor(model);
      if (opencodeContext) {
        const localCatalog = path.join(__dirname, 'catalogs', 'opencode-go.json');
        args.push('-c', `model_catalog_json=${JSON.stringify(localCatalog)}`);
        args.push('-c', `model_context_window=${opencodeContext}`);
      }
    } else if (spec.provider === 'zai-a' || spec.provider === 'zai-p') {
      // Wire Responses nativa di Z.AI — niente AnthMorph e nessuna
      // traduzione: previous_response_id e streaming restano semantica nativa.
      // namespace_tools=false NON serve (era del proxy); i parametri di
      // robustezza sono quelli degli altri wrapper Responses misurati, e il
      // catalogo porta i metadata reali del server (context window 1M).
      const zaiId = `zai_${spec.provider.slice(-1)}`;
      const zaiEnvKey = spec.provider === 'zai-a' ? 'ZAI_API_KEY_A' : 'ZAI_API_KEY_P';
      env[zaiEnvKey] = cred.value;
      args.push(...codexProviderArgs(zaiId, 'Z.AI (Responses nativo)', profile.endpoint, zaiEnvKey));
      args.push('-c', `model_providers.${zaiId}.request_max_retries=4`);
      args.push('-c', `model_providers.${zaiId}.stream_max_retries=10`);
      args.push('-c', `model_providers.${zaiId}.stream_idle_timeout_ms=300000`);
      const zaiCatalog = path.join(__dirname, 'catalogs', 'zai-responses.json');
      if (fs.existsSync(zaiCatalog)) {
        args.push('-c', `model_catalog_json=${JSON.stringify(zaiCatalog)}`);
        args.push('-c', `model_context_window=${ZAI_RESPONSES_CONTEXT}`);
      }
    } else if (spec.provider === 'custom') {
      env[spec.envKey] = cred.value;
      args.push(...codexProviderArgs(spec.providerId, spec.displayName, spec.baseUrl, spec.envKey));
      // Onora `models` (engine definition, già validato) come gli altri
      // provider — deriva model_catalog_json e model_context_window, così
      // Codex-VL non ricade sul fallback 272K. Senza `models` -> null (no regressione).
      const customMeta = customCatalogFor(spec, model, declaredModels, home);
      if (customMeta) {
        args.push('-c', `model_catalog_json=${JSON.stringify(customMeta.catalogPath)}`);
        args.push('-c', `model_context_window=${customMeta.contextWindow}`);
      }
    }
    if (model) args.push('-m', model);
    // Materializzatore per cella (stesse regole del ramo claude, meccanismi
    // nativi del client): profilo v2 sotto CODEX_HOME lanciato con -p. Il
    // profilo RIDUCE la superficie della config utente (mai toccata);
    // FAIL-CLOSED come il claude: profilo non scrivibile = launch rifiutato,
    // mai una cella con la superficie intera dove l'operatore ha ristretto.
    {
      const { effectiveCapabilities } = require('./definitions.js');
      const eff = effectiveCapabilities(cell || {}, { capabilityProfiles: cfg.capabilityProfiles || null });
      const daMaterializzare = eff.declared.mcp !== undefined || eff.declared.skills !== undefined || eff.declared.ondemand !== undefined;
      if (!eff.legacy && daMaterializzare) {
        // Stessa regola del ramo claude: un nome dichiarato che la config
        // utente non definisce sparisce in silenzio dal profilo — rifiuta
        // qui, prima di scrivere qualsiasi cosa. Catalogo vuoto (config
        // assente/vuota) + nomi dichiarati = nomi sconosciuti; `mcp: []`
        // resta valido (niente nomi da confrontare).
        const { servers, skills } = codexSurfaceNames(readCodexUserToml(path.join(home, '.codex')));
        const parti = [];
        const sconosciuteMcp = (eff.declared.mcp || []).filter((n) => !servers.includes(n));
        const sconosciuteOndemand = (eff.declared.ondemand || []).filter((n) => !servers.includes(n));
        const sconosciuteSkills = (eff.declared.skills || []).filter((n) => !skills.includes(n));
        if (sconosciuteMcp.length) parti.push(`capability mcp sconosciuta al client: ${sconosciuteMcp.join(', ')}`);
        if (sconosciuteOndemand.length) parti.push(`capability ondemand sconosciuta al client: ${sconosciuteOndemand.join(', ')}`);
        if (sconosciuteSkills.length) parti.push(`capability skills sconosciuta al client: ${sconosciuteSkills.join(', ')}`);
        if (parti.length) {
          const motivo = parti.join('; ');
          return { ok: false, reason: motivo, mcpCellRefused: motivo, mcpCellRefusedCode: 'CAPABILITY_UNKNOWN_NAME' };
        }
        let file;
        try {
          file = writeCellCodexProfile(String(cell?.id || 'cella'), eff.declared, path.join(home, '.codex'));
        } catch (e) {
          const motivo = `profilo per cella non scrivibile: ${e.message}`;
          return { ok: false, reason: motivo, mcpCellRefused: motivo, mcpCellRefusedCode: 'CAPABILITY_PROFILE_UNWRITABLE' };
        }
        args.push('-p', path.basename(file).replace(/\.config\.toml$/, ''));
      }
    }
  } else if (spec.client === 'pi') {
    if (profile.auth !== 'none' && profile.auth !== 'login' && cred.value) env[cred.envKey] = cred.value;
    if (spec.provider === 'custom') args.push('--extension', writePiProviderExtension(spec, home, declaredModels));
    else if (profile.piExtension) args.push('--extension', writePiProviderExtension({
      providerId: profile.piProvider, displayName: profile.label.replace(/^Pi · /, ''),
      baseUrl: profile.piExtension.baseUrl, apiKey: profile.piExtension.apiKey,
      protocol: profile.protocol, model, envKey: cred.envKey, models: profile.piExtension.models,
    }, home));
    if (spec.provider !== 'native') args.push('--provider', spec.provider === 'custom' ? spec.providerId : profile.piProvider);
    if (model) args.push('--model', model);
    if (spec.provider === 'alibaba-token-plan' && model === 'qwen3.8-max') args.push('--thinking', 'xhigh');
  } else if (spec.client === 'qwen') {
    // Qwen Code delega autenticazione e configurazione al proprio login: niente
    // env provider, niente credenziali su argv, NESSUN --mcp-config (MCP vive
    // nella configurazione utente/progetto di Qwen; mai --strict-mcp-config,
    // che spegnerebbe proprio i server dell'utente). 0.9.83 = solo 0.x
    // (release stabili >= 0.27.2, deciso dal gate): un SOLO --approval-mode
    // (standard=default, unsafe=yolo; --yolo mai aggiunto: il CLI rifiuta la
    // combinazione). Mai --permission-mode né --config-dir né
    // bypass_permissions (flag della generazione 1.0, fuori dal prodotto),
    // mai -p/--print/posizionale (headless). --model prima del prompt;
    // identita' su --append-system-prompt; primo turno su
    // --prompt-interactive, esattamente UNA volta. Un prompt che inizia con
    // '-' viaggia in forma '--flag=valore' per restare un valore.
    const gateQ = qwenVersionGate(info.binary, cfg);
    if (!gateQ.ok) return { ok: false, info, reason: gateQ.reason };
    // TOCTOU: il file qualificato dev'essere ancora quello al lancio. Il probe
    // e lo spawn parlano dello stesso realpath; dopo UNA riconfigurazione un
    // file ancora diverso rifiuta l'avvio.
    const stabile = qwenStillQualified(info.binary, gateQ, cfg);
    if (!stabile.ok) return { ok: false, info, reason: stabile.reason };
    args.push('--approval-mode', effectivePolicy === 'unsafe' ? 'yolo' : 'default');
    if (model) args.push('--model', model);
    if (cell?.prompt) {
      if (cell.prompt.startsWith('-')) {
        args.push(`--append-system-prompt=${cell.prompt}`);
        args.push(`--prompt-interactive=${cell.prompt}`);
        promptHandledInline = true;
      } else {
        args.push('--append-system-prompt', cell.prompt);
        args.push('--prompt-interactive');
      }
    }
  } else if (spec.client === 'agy') {
    // Agy delega l'autenticazione al proprio login locale (auth: 'login'): niente
    // env provider, niente credenziali copiate. Argv diretto: --model prima del
    // prompt; --prompt-interactive e' l'ultima coppia (il prompt value e' accodato
    // dal push generico qui sotto). Senza prompt parte il TUI interattivo `agy`.
    if (model) args.push('--model', model);
    if (cell?.prompt) args.push('--prompt-interactive');
  } else if (spec.client === 'grok') {
    // Grok Build delega l'autenticazione al proprio login locale (auth 'login'):
    // niente env provider, niente credenziali su argv. `--model` prima del
    // prompt; il prompt e' bare posizionale (`grok [OPTIONS] [PROMPT]`), accodato
    // dal push generico qui sotto come ultimo argomento. Senza prompt parte il
    // TUI interattivo nella cwd della cella.
    if (model) args.push('--model', model);
  } else if (spec.client === 'opencode') {
    // OpenCode TUI (0.9.75, misurato su 1.18.33): auth delegata al login/locale
    // del client (gateway `opencode`, free tier anche senza credenziali) —
    // niente env provider, niente credenziali su argv, NE' config scritta da
    // NexusCrew: MCP e provider custom restano nell'opencode.jsonc dell'utente
    // (o nel file per-cella che l'operatore passa con OPENCODE_CONFIG, che
    // qui non si compone). `--standalone` NON esiste in 1.18.33: ogni
    // invocazione gira col proprio server e muore con essa (misurato con ps
    // dopo la chiusura), quindi il TUI parte nudo — quel flag sarebbe servito
    // per un server di background condiviso per utente che questa versione non
    // avvia. Il modello viaggia come `-m provider/model`: un id senza `/`
    // e' del gateway integrato (`opencode/<model>`), uno gia' prefissato
    // passa tale e quale (l'operatore che ha config sue sa cosa chiede).
    // Il prompt di cella va su `--prompt` (precompila la casella di input,
    // pattern di agy --prompt-interactive): il posizionale e' il PATH di
    // progetto, mai testo. Niente send-keys: il classifier di readiness
    // (prompt-delivery) copre kimi/claude/vl e un marker nuovo va misurato
    // sul TUI vivo prima di essere fidato — residuo dichiarato.
    if (model) args.push('-m', model.includes('/') ? model : `opencode/${model}`);
    if (cell?.prompt) args.push('--prompt');
  } else if (spec.client === 'vl') {
    // VL/Vivling runtime TUI: auth is handled by the runtime in every variant
    // (config.toml / VL_API_KEY by name via envPassthrough), never
    // credentials on argv. The model chosen in the UI travels via VL_MODEL
    // and the per-cell prompt via a file on the runtime system
    // (VL_SYSTEM_APPEND_FILE, gate below). No --model on argv: the TUI starts
    // without arguments.
    //
    // Per-cell identity: every vl cell gets its OWN
    // XDG_STATE/DATA/CONFIG trio under the NexusCrew state tree, keyed by
    // owner instanceId + cellId (slug + hash: no collisions, no slugs
    // traversing out; where that name would push the control socket past
    // sun_path the directory is the hash alone — vlCellBaseDir). One state
    // host per directory means two cells on the
    // same engine are isolated down to the host — the shared-folder incident
    // cannot repeat. Paths are computed HERE, on the executor
    // node, never from a federated viewer.
    let vlDirs;
    try {
      vlDirs = ensureVlCellDirs(home, cfg.vlOwnerInstanceId || null, cell?.id);
    } catch (e) {
      // The per-cell identity directory is not an optional nicety: without it
      // the runtime would fall back to a SHARED state tree — exactly the
      // cross-cell incident this closes. Unsafe id / hostile symlinks refuse
      // the launch, declared, instead of degrading into a shared folder.
      return { ok: false, info, reason: `directory identità vl per la cella non creabile in sicurezza: ${e.message}` };
    }
    Object.assign(env, vlDirs.env);
    vlCellEnv = vlDirs.env;
    // vlBinary: declared -> validated on this node and used for
    // BOTH the version probes and the spawn (info.binary is what
    // composeClientInvocation launches). Invalid -> the cell refuses, NEVER a
    // silent PATH fallback. Absent -> the PATH binary, exactly as before.
    if (spec.vlBinary) {
      const resolvedBinary = resolveVlBinary(spec.vlBinary);
      if (!resolvedBinary.ok) return { ok: false, info, reason: resolvedBinary.reason };
      info.binary = resolvedBinary.resolved;
    }
    // Catalog copy: every launch REFRESHES the cell's private
    // config/vl/config.toml (atomic, 0600) from the current source. The
    // cell's selected.toml is never created nor touched; secrets are never
    // copied (they only travel by NAME via envPassthrough), and the operator's
    // selected.toml / secrets.env are never imported. A missing or unreadable
    // source catalog refuses the launch, declared.
    //
    // La SORGENTE del catalogo e' una cosa sola, decisa qui: esplicita
    // (vlConfigFile) o, per vl.native senza quel campo, il catalogo
    // dell'operatore sul nodo esecutore. L'overlay generato viene
    // RIGENERATO dalla sorgente corrente a ogni lancio: un cambio di engine
    // o la rimozione del campo non lasciano un catalogo vecchio nella cella.
    // Senza sorgente valida il lancio e' rifiutato, dichiarato: niente
    // catalogo precedente e niente default implicito del provider.
    const vlNativeEngine = spec.provider === 'native';
    const vlSource = spec.vlConfigFile
      ? { path: spec.vlConfigFile, kind: 'dichiarato' }
      : (vlNativeEngine ? { path: vlOperatorCatalogPath(cfg, home), kind: "dell'operatore" } : null);
    if (vlSource) {
      // Si VERIFICA, si LEGGE e si PARSA prima di scrivere: il contenuto
      // copiato e' esattamente quello validato, e un catalogo rotto non
      // lascia un overlay a meta'. La sorgente deve essere un file REGOLARE
      // e stare FUORI dall'overlay generato: una FIFO bloccherebbe la
      // lettura, e l'overlay (o un suo alias) copiato su se stesso non e'
      // una sorgente.
      const letto = readVlCatalogSource(vlSource.path, vlDirs.configVlDir);
      if (!letto.ok) {
        removeVlCellCatalogQuietly(vlDirs.configVlDir);
        return { ok: false, info, reason: `${letto.reason} (fonte: ${vlSource.kind})` };
      }
      const text = letto.text;
      const parsed = vlCatalogProfileSet(text);
      if (!parsed.ok) {
        removeVlCellCatalogQuietly(vlDirs.configVlDir);
        return { ok: false, info, reason: `catalogo vl non valido (${vlSource.path}): ${parsed.reason} — avvio rifiutato invece di partire da un catalogo illeggibile (fonte: ${vlSource.kind})` };
      }
      try {
        writeVlCellCatalog(vlDirs.configVlDir, vlSource.path, text);
        vlCatalogSource = text;
      } catch (e) {
        removeVlCellCatalogQuietly(vlDirs.configVlDir);
        return { ok: false, info, reason: `catalogo vl non copiabile (${vlSource.path}): ${e.message} — avvio rifiutato invece di partire senza catalogo (fonte: ${vlSource.kind})` };
      }
    } else {
      // Nessuna sorgente: l'overlay generato NON sopravvive al cambio di
      // engine. Un catalogo dell'engine precedente, rimasto nella cella, e'
      // un'eredit' invisibile — e il motore di questa riga e' proprio
      // l'overlay, non la sua copia.
      try {
        removeVlCellCatalog(vlDirs.configVlDir);
      } catch (e) {
        return { ok: false, info, reason: `overlay vl generato non rimosso (${vlDirs.configVlDir}): ${e.message} — avvio rifiutato invece di partire con un catalogo precedente` };
      }
    }
    // vlProfile: single `-p <name>` argument; the profile
    // decides provider/base/model/effort unless NC carries an explicit
    // operator choice. Precedence, tested: explicit NC choice > profile >
    // the cell's selected.toml. In profile mode the provider/base pair is
    // NEUTRALIZED (not merely not-composed): inherited or envPassthrough
    // reintroductions of VL_PROVIDER/VL_BASE_URL are dropped after this
    // branch — as are VL_MODEL/VL_EFFORT when NC has no explicit choice.
    // VL_API_KEY and the profile's key names are never touched.
    if (spec.vlProfile) {
      if (!vlCatalogSource) {
        return { ok: false, info, reason: `vlProfile "${spec.vlProfile}" senza catalogo: nessuna sorgente (vlConfigFile o catalogo dell'operatore) in cui il profilo possa esistere` };
      }
      const catalogo = vlCatalogProfileSet(vlCatalogSource);
      if (!catalogo.ok) {
        return { ok: false, info, reason: `catalogo vl non valido (${vlSource.path}): ${catalogo.reason} — avvio rifiutato invece di partire da un catalogo illeggibile` };
      }
      if (!catalogo.profiles.has(spec.vlProfile)) {
        return { ok: false, info, reason: `profilo vl "${spec.vlProfile}" non dichiarato nel catalogo (${vlSource.path}) — profilo inesistente rifiutato esplicitamente` };
      }
      args.push('-p', spec.vlProfile);
      vlNeutralize.push('VL_PROVIDER', 'VL_BASE_URL');
      if (!model) vlNeutralize.push('VL_MODEL');
      if (!spec.effort) vlNeutralize.push('VL_EFFORT');
    } else if (spec.provider === 'custom') {
      // il protocollo scelto nel custom E' il provider wire: il ramo custom di
      // normalizeManagedSpec ha gia' garantito che sia uno dei tre che il
      // runtime parla e che baseUrl esista (endpoint obbligatorio: un default
      // su anthropic-bearer spedirebbe un bearer all'API vera di Anthropic).
      env.VL_PROVIDER = spec.protocol;
      env.VL_BASE_URL = spec.baseUrl;
    } else if (spec.provider !== 'native') {
      // Variante remota: la coppia e' obbligatoria, non condizionale. Un profilo
      // senza vlProvider o endpoint non e' «un caso in cui non componiamo
      // nulla»: e' uno stato impossibile del catalogo che, degradando, manderebbe
      // la cella sui default interni (Ollama locale) mentre la UI dice il
      // contrario. Si rifiuta NOMINANDO il campo che manca — stessa forma del
      // fail-closed delle chiavi, che dice quale variabile manca, non «errore».
      if (!profile.vlProvider) {
        return { ok: false, info, reason: `vl profile ${profile.id}: campo vlProvider mancante — variante remota rifiutata invece di ricadere sui default locali in silenzio` };
      }
      if (!profile.endpoint) {
        return { ok: false, info, reason: `vl profile ${profile.id}: campo endpoint mancante — variante remota rifiutata invece di ricadere sui default locali in silenzio` };
      }
      env.VL_PROVIDER = profile.vlProvider;
      env.VL_BASE_URL = profile.endpoint;
    }
    // Explicit NC model choice beats the profile (env composed only when the
    // operator actually chose; without a choice profile/selected.toml decides
    // and any ambient VL_MODEL was neutralized above).
    //
    // On `vl.native` without a fixed profile the chosen value is a SELECTOR (a
    // profile id, or the model of exactly one profile of the node). Whether it may
    // travel in VL_MODEL depends on the binary that will actually run, which is
    // asked below, after the whole environment is composed: the decision is
    // `vlSelector` (see `vlSelectorLaunch`). Every other variant keeps the raw
    // model on VL_MODEL as before.
    if (model) {
      if (spec.provider === 'native' && !spec.vlProfile) vlSelector = model;
      else env.VL_MODEL = model;
    }
    // Effort: only declared levels (validated at normalize
    // against the model descriptor), and only if the CHOSEN binary's runtime
    // reads VL_EFFORT — version-gated like the prompt gate, fail-closed with a
    // declared refusal instead of a silently ignored request.
    if (spec.effort) {
      const effortGate = vlEffortGate(info.binary, cfg);
      if (!effortGate.ok) return { ok: false, info, reason: effortGate.reason };
      env.VL_EFFORT = spec.effort;
    }
    // Diagnostics without secrets: which binary will run, which vl profile,
    // which effort, where the cell state lives. Distinguishes engine (info
    // already carries it), vl profile and effective model for the operator.
    info.vlRuntime = {
      binary: info.binary,
      profile: spec.vlProfile || '',
      effort: spec.effort || '',
      stateDir: vlDirs.base,
    };
    // Per-cell prompt: file composed on the runtime system
    // (VL_SYSTEM_APPEND_FILE). The version gate lives in code, not in hope:
    // below 0.3.1 the variable is silently ignored, and a cell starting without
    // its own prompt without saying so is the defect this branch closes,
    // not the remedy. Degrading = NOT composing the env (never a promise the
    // runtime discards) + declaring the reason.
    const gate = vlSystemAppendGate(info.binary, cfg);
    if (gate.ok) {
      try {
        env.VL_SYSTEM_APPEND_FILE = writeVlCellPrompt(cell, home);
      } catch (e) {
        vlPromptDegraded = `file del prompt di cella non scrivibile in sicurezza: ${e.message}`;
      }
    } else {
      vlPromptDegraded = gate.reason;
    }
  } else if (spec.client === 'kimi') {
    // Kimi Code CLI nativo: auth e provider gestiti dal CLI (login device-code,
    // config.toml): niente env provider, niente credenziali su argv. Il CLI non
    // documenta un flag prompt interattivo (`kimi -p` e' non-interattivo, senza
    // TUI): il prompt della cella NON va su argv ma viene iniettato via
    // bracketed paste dopo la readiness (promptMode 'send-keys' qui sotto,
    // reiniettato anche ai restart supervisionati). Senza argomenti parte il
    // TUI interattivo nella cwd della cella.
    if (model) args.push('--model', model);
  }
  // The codex-vl TUI starts the app-server daemon itself, so this
  // launcher-owned switch must be in the child environment (not argv). A
  // definition-level value is an explicit user override; cfg.env is retained
  // as the runtime compatibility override for callers that do not carry a
  // parsed engine definition. Other managed clients never receive this key.
  if (spec.client === 'codex-vl') {
    // REQUIRED=1 ha senso SOLO quando l'authority mode e' attivo e
    // l'authority e' costruibile (credenziali presenti). Fuori di quello il
    // relay non puo' emettere subject: forzare 1 produce daemon che non
    // partono (fail-closed senza canale) o attach con `revoked` sistematico.
    const identityMode = cfg.fleetIdentityMode
      || (cfg.fleet && cfg.fleet.identity && cfg.fleet.identity.mode)
      || 'legacy';
    const identityCredentialsDistinct = (a, b) => (a && b
      ? Buffer.from(String(a)).compare(Buffer.from(String(b))) !== 0
      : false);
    const identityAuthorityReady = !!(cfg.identityAuthority
      || (cfg.identityDaemonCredential && cfg.identityLauncherCredential
        && identityCredentialsDistinct(cfg.identityDaemonCredential, cfg.identityLauncherCredential)));
    const identityAuthorityFault = cfg.identityAuthorityFault
      || (cfg.identityDaemonCredential && cfg.identityLauncherCredential
        && !identityCredentialsDistinct(cfg.identityDaemonCredential, cfg.identityLauncherCredential)
        ? 'daemon and launcher credentials are identical' : null);
    const logLine = typeof cfg.log === 'function' ? cfg.log : null;
    const definitionEnv = engine && engine.env;
    const runtimeEnv = cfg && cfg.env;
    const hasDefinitionOverride = definitionEnv && Object.prototype.hasOwnProperty.call(
      definitionEnv, CODEX_APP_SERVER_IDENTITY_REQUIRED,
    );
    const hasRuntimeOverride = runtimeEnv && Object.prototype.hasOwnProperty.call(
      runtimeEnv, CODEX_APP_SERVER_IDENTITY_REQUIRED,
    );
    const authorityActive = identityMode === 'authority' && identityAuthorityReady;
    // Authority configurata ma non costruibile (credenziali assenti, identiche
    // o con permessi sbagliati): la cella protetta NON parte. Esportare '0' con
    // una riga di log era un degrado silenzioso — il child partiva standalone e
    // il motivo viveva solo nel log. Il rifiuto lo applica il launcher, col
    // codice IDENTITY_AUTHORITY_UNAVAILABLE (runtime.js); qui si dichiara il
    // MOTIVO, senza valori.
    const authorityUnavailable = identityMode === 'authority' && !identityAuthorityReady
      ? (identityAuthorityFault || 'authority credentials missing')
      : '';
    const requiredOverride = hasDefinitionOverride && typeof definitionEnv[CODEX_APP_SERVER_IDENTITY_REQUIRED] === 'string'
      ? definitionEnv[CODEX_APP_SERVER_IDENTITY_REQUIRED]
      : hasRuntimeOverride && typeof runtimeEnv[CODEX_APP_SERVER_IDENTITY_REQUIRED] === 'string'
        ? runtimeEnv[CODEX_APP_SERVER_IDENTITY_REQUIRED] : null;
    if (authorityUnavailable || (!authorityActive && requiredOverride === '1')) {
      identityChannel = false;
      identityAuthorityUnavailable = authorityUnavailable || 'required identity channel needs ready authority';
      if (logLine) logLine('fleet identity: protected cell launch refused — ' + identityAuthorityUnavailable);
    } else if (hasDefinitionOverride && typeof definitionEnv[CODEX_APP_SERVER_IDENTITY_REQUIRED] === 'string') {
      env[CODEX_APP_SERVER_IDENTITY_REQUIRED] = definitionEnv[CODEX_APP_SERVER_IDENTITY_REQUIRED];
      identityChannel = env[CODEX_APP_SERVER_IDENTITY_REQUIRED] === '1';
    } else if (hasRuntimeOverride && typeof runtimeEnv[CODEX_APP_SERVER_IDENTITY_REQUIRED] === 'string') {
      env[CODEX_APP_SERVER_IDENTITY_REQUIRED] = runtimeEnv[CODEX_APP_SERVER_IDENTITY_REQUIRED];
      identityChannel = env[CODEX_APP_SERVER_IDENTITY_REQUIRED] === '1';
    } else if (authorityActive) {
      env[CODEX_APP_SERVER_IDENTITY_REQUIRED] = CODEX_APP_SERVER_IDENTITY_REQUIRED_DEFAULT;
      identityChannel = env[CODEX_APP_SERVER_IDENTITY_REQUIRED] === '1';
    } else {
      env[CODEX_APP_SERVER_IDENTITY_REQUIRED] = '0';
      identityChannel = false;
      if (logLine) {
        logLine(`fleet identity: CODEX_APP_SERVER_IDENTITY_REQUIRED=0 (identity mode '${identityMode}')`);
      }
    }
  }
  // One resolved launch decision controls the channel and the final isolation arguments.
  const isolateCodex = (spec.client === 'codex' || spec.client === 'codex-vl')
    && !identityAuthorityUnavailable && identityChannel !== true;
  const resolvedIdentityRequired = env[CODEX_APP_SERVER_IDENTITY_REQUIRED];
  // Prompt su argv (0.8.47) SOLO per i client senza percorso classified
  // delivery. Dalla 0.9.41: TUTTE le claude.* passano a consegna
  // ritardata (kimi.* le avevano dal 0.8.47) — promptMode 'send-keys' con
  // deliverBootstrapPrompt (readiness classificata + at-most-once + gate
  // readiness MCP sui log cache del client): il bootstrap NON parte più
  // prima della handshake MCP e non compare in argv (visibile in ps / perso
  // dietro consenso/onboarding). Da quel giro anche vl: il file
  // VL_SYSTEM_APPEND_FILE resta (system prompt: identità persistente della
  // cella) MA cell.prompt viene consegnato ANCHE come primo turno utente via
  // classified delivery, una sola volta per incarnazione (claim del launcher,
  // v. vl-bootstrap-claim.js) — niente prompt in argv per costruzione.
  // shell e' one-shot/login: nessun posizionale per costruzione.
  const promptViaDelivery = spec.client === 'kimi' || spec.client === 'claude' || spec.client === 'vl';
  // vl is a TUI without a prompt surface (`vl [OPTIONS]`, no prompt flag):
  // it NEVER receives the per-cell prompt on argv — the per-cell file
  // (VL_SYSTEM_APPEND_FILE) keeps the system identity and the FIRST user
  // turn travels via the classified send-keys path guarded by the launcher
  // claim (see vl-bootstrap-claim.js).
  // nexuscrew-store source: neutralize the profile's env set in the composed
  // child env (unset, never empty), so the runtime cannot leak credentials that
  // the local store is meant to own.
  applyStoreNeutralization(env, spec, profile);
  // Resolve envPassthrough AFTER the provider branches. Each declared name is
  // read from the credentialSources (same order as credential() 'auto': runtime
  // -> store -> shell -> key files -> legacy) and injected into the child env.
  // Per nome, mai in blocco. A name that is declared but absent from every source
  // fails CLOSED but not obscure: the reason names it, so a misconfigured cell
  // says what is missing instead of starting silent and breaking later. (vl.auth
  // is 'none': without this, the vl branch composes no provider env at all, yet
  // the runtime needs its own config vars — whose names are not fixed in the vl
  // binary, so the operator declares the ones their config uses.)
  if (spec.envPassthrough && spec.envPassthrough.length) {
    const sources = credentialSources(cfg, home);
    for (const name of spec.envPassthrough) {
      // vl profile mode: a neutralized name is DROPPED, not resolved — the
      // profile (or the explicit NC choice) owns that field, and an ambient or
      // passthrough value would silently override the catalog the operator
      // pointed the cell at. Dropping also skips the fail-closed "name not
      // set" refusal: the value is not supposed to arrive at all.
      if (vlNeutralize.includes(name)) continue;
      // qwen 0.x: QWEN_CONFIG_DIR non passa mai dal passthrough. La
      // neutralizzazione e' VOLUTA: una QWEN_CONFIG_DIR ambientale nata per
      // la generazione 1.0 non deve ridirigere lo store nativo della 0.x,
      // che non conosce config-dir (NexusCrew non compone piu' nessuna
      // radice: nessuna riassegnazione finale che possa vincere).
      if (spec.client === 'qwen' && name === 'QWEN_CONFIG_DIR') continue;
      // Defense in depth: normalizeManagedSpec already refuses a vl spec whose
      // passthrough carries a VL_* engine-choice name; this guard keeps the
      // promise even for callers that bypass normalization (the value would be
      // composed AFTER the vl branch and silently win over the engine choice).
      if (spec.client === 'vl' && VL_OWNED_ENV.has(name)) continue;
      // Idem per il trio XDG: sono l'identita' per cella, non una credenziale.
      // normalizeManagedSpec li rifiuta gia' alla sorgente; qui la difesa in
      // profondita' tiene la promessa anche per chi chiama questa funzione
      // senza passare dalla validazione.
      if (spec.client === 'vl' && VL_CELL_DIR_ENV.has(name)) continue;
      const value = sources.runtime[name] || sources.local[name] || sources.shell[name]
        || sources.keys[name] || sources.legacy[name];
      if (!value) {
        return { ok: false, info, reason: `envPassthrough name "${name}" is not set in any credential source (environment, nexuscrew-store, ${path.basename(shellProvidersPath(cfg, home))}, key files, legacy)` };
      }
      env[name] = value;
    }
  }
  // Same neutralization applied to the composed env itself: defense in depth
  // for any future path that reintroduces these names after the vl branch.
  for (const name of vlNeutralize) delete env[name];
  // Assegnazione FINALE del trio XDG per cella: riassegnata qui, dopo il
  // loop di passthrough e dopo la neutralizzazione, cosi' l'ultima parola e'
  // di NexusCrew. Senza questo, un valore di passthrough (o un'eredità
  // ambientale iniettata piu' a valle) sovrascriverebbe in silenzio
  // l'identita' per cella e due celle finirebbero sulla stessa directory.
  if (vlCellEnv) Object.assign(env, vlCellEnv);
  if (vlSelector) {
    const decided = vlSelectorLaunch(vlSelector, { binary: info.binary, env, cfg, catalogText: vlCatalogSource });
    if (!decided.ok) return { ok: false, info, reason: decided.reason };
    if (decided.bridgeProfile) args.push('-p', decided.bridgeProfile);
    else env.VL_MODEL = vlSelector;
    if (info.vlRuntime) info.vlRuntime.selector = decided.diagnostic;
  }
  if (spec.client === 'codex-vl' && env[CODEX_APP_SERVER_IDENTITY_REQUIRED] !== resolvedIdentityRequired) {
    return { ok: false, info, reason: 'Fleet identity environment passthrough conflicts with the resolved launch decision' };
  }
  if (isolateCodex) {
    const gate = codexEmbeddedGate(info.binary, cfg, spec.client);
    if (!gate.ok) return { ok: false, info, reason: gate.reason };
    if (gate.embedded) args.push('--no-daemon');
    if (gate.embedded) try {
      const { servers } = codexSurfaceTables(readCodexUserToml(path.join(home, '.codex')));
      const bridge = servers.get('nexuscrew');
      if (bridge && bridge.enabled !== false) {
        if (bridge.env && CODEX_MCP_CONTEXT_ENV.some(name => Object.prototype.hasOwnProperty.call(bridge.env, name))) {
          return { ok: false, info, reason: 'Codex embedded MCP identity cannot use static context overrides: remove the NexusCrew identity keys from mcp_servers.nexuscrew.env' };
        }
        const names = [...new Set([...(Array.isArray(bridge.env_vars) ? bridge.env_vars : []), ...CODEX_MCP_CONTEXT_ENV])];
        args.push('-c', `mcp_servers.nexuscrew.env_vars=${JSON.stringify(names)}`);
      }
    } catch (_) {
      return { ok: false, info, reason: 'Codex embedded MCP identity requires a readable, valid MCP configuration' };
    }
  }
  if (spec.client !== 'shell' && spec.client !== 'vl' && !promptViaDelivery && !promptHandledInline && cell?.prompt) args.push(cell.prompt);
  let command = info.binary;
  if (needsExplicitNode(info.binary, cfg.platform || process.platform, cfg.env || process.env)) {
    command = cfg.nodeExecPath || process.execPath;
    args.unshift(info.binary);
  }
  return { ok: true, info, activityDir, engine: {
    ...engine, command, args, env,
    promptMode: promptViaDelivery ? 'send-keys' : 'managed-argv', clientBinary: info.binary,
    // Canale identita' (vedi sopra): assente per i client senza REQUIRED, cosi'
    // il payload resta quello di prima e il supervisore conserva il default.
    ...(identityChannel === null ? {} : { identityChannel }),
    ...(identityAuthorityUnavailable ? { identityAuthorityUnavailable } : {}),
    ...(vlPromptDegraded ? { vlPromptDegraded } : {}),
    ...(spec.client === 'shell' ? { shellOneShot } : {}),
  } };
}

function publicCatalog() {
  return CATALOG.filter((p) => !p.legacy && (p.core || p.default || p.custom)).map((p) => ({
    id: p.id, client: p.client, clientLabel: CLIENT_LABELS[p.client], provider: p.provider,
    credentialProfile: p.credentialProfile || '', label: p.label, protocol: p.protocol,
    auth: p.auth, endpoint: p.endpoint || '', model: p.model || '', models: [...(p.models || [])],
    protocols: [...(p.protocols || [p.protocol])], supportsUnsafe: !['pi', 'shell', 'vl'].includes(p.client), requiresModel: !!p.requiresModel || !!p.custom,
    permissionPolicyDefault: p.client === 'claude' ? 'unsafe' : 'standard',
    // Solo il client claude riceve MCP gestito da NexusCrew (cellMcpArgs
    // sharedMcpArgs nel ramo claude di resolveManagedEngine). Per ogni altro
    // client (codex, vl, kimi, pi, agy, grok) `cell.mcp` e' INERTE: la cella lo
    // accetta ma non ha effetto, perche' i server MCP li registra il client nel
    // proprio file di config nativo, non NexusCrew. La vista lo dice cosi' la
    // finestra puo' avvertire l'operatore NEL PUNTO in cui sceglie cell.mcp,
    // invece di confermare un no-op silenzioso.
    mcpManaged: p.client === 'claude',
    rc: !!p.rc, custom: !!p.custom, default: !!p.default, notice: p.notice || '',
    // 'login'/'none' non sono variabili d'ambiente: nessuna KEY section per gli
    // engine che delegano l'auth al login del CLI (rappresentazione onesta).
    credentialEnv: p.auth === 'dynamic' ? !!p.credentialEnv
      : (p.auth !== 'login' && p.auth !== 'none' && ENV_KEY_RE.test(p.auth || '') ? p.auth : false),
    defaultEnvKey: p.defaultEnvKey || '',
  }));
}

module.exports = {
  knownMcpServerNames,
  filesRootDi,
  CATALOG, OLLAMA_CLOUD_MODELS, OLLAMA_CONTEXT, OLLAMA_MODEL_CAPABILITIES, ollamaCloudCatalogModels, ALIBABA_TOKEN_PLAN_MODELS,
  TETTO_FINESTRA_COMPATTAZIONE, tettoFinestraCompattazione,
  ALIBABA_CODEX_MODELS, ALIBABA_TOKEN_PLAN_CONTEXT, ALIBABA_PI_MODELS,
  OPENCODE_GO_MESSAGES_MODELS, OPENCODE_GO_RESPONSES_MODELS, OPENCODE_GO_CHAT_MODELS, OPENCODE_GO_LIMITS,
  OPENCODE_GO_ANTHROPIC_ROOT, OPENCODE_GO_API_BASE,
  CLIENT_LABELS, CLIENT_ORDER, engineClient, ordinaEngine, isStandardClient, normalizeManagedSpec, profileFor,
  defaultDefinitions, defaultShellEngine, defaultAgyEngine, defaultQwenEngine, defaultKimiEngine, defaultGrokEngine, defaultVlEngine, describeManaged, describeCatalogCredential, discoverOllamaModels, engineModelDiscoveryPlan, modelListingCredential, resolveManagedEngine, needsExplicitNode,
  discoverPiModels, EXTERNAL_DISCOVERY_TIMEOUT_MS, parseEnvFile, parseProviderShellFile, findBinary, publicCatalog, writePiProviderExtension, customCatalogFor,
  codexSurfaceNames, writeCellCodexProfile,
  writeVlCellPrompt, vlSystemAppendGate,
  ensureVlCellDirs, vlCellBaseDir, vlCellSocketFit, vlCellSocketRefusal, setVlSocketRefusalExceptionForTestsOnly,
  writeVlCellCatalog, vlCatalogProfiles,
  vlOperatorCatalogPath, removeVlCellCatalog,
  resolveVlBinary, vlEffortGate, vlEffortMinVersion: () => [...VL_EFFORT_MIN], vlVersionAtLeast,
  extraModelsFrom, declaredModelsFor, declaredFor,
  providerKeyPaths, parseProviderKeyFiles, credentialSources, credential, CREDENTIAL_SOURCE_VALUES,
  credentialEnvNeutralizeSet, applyStoreNeutralization,
  ensureKimiClaudeConfig, ensureAlibabaClaudeConfig, resolveInteractiveShell,
  shellLoginArgs, shellConfiguredCommandArgs, ENV_KEY_RE,
};
