import { NextRequest, NextResponse, after } from 'next/server';
import crypto from 'node:crypto';
import {
  getAccounts,
  pickAccount,
  getAccessToken,
  getAntigravityHeaders,
  transformOpenAIToAntigravity,
  resolveWireModel,
  isCardExporterModel,
  createGroundingCollector,
  recordGroundingMetadata,
  formatGroundingMarkdown,
} from './antigravity';
import { exportCharacterCard } from './cardExporter';
import {
  deriveChatFingerprint,
  getOrCreateChatSession,
  saveChatSession,
  recordTurnsIntoSession,
  extractInjectedLore,
} from './memory';
import {
  getActiveInjectionsFormatted,
  detectInChatCommand,
  executeInChatCommand
} from './injections';
import {
  resolveOpenCodeModel,
  executeOpenCodeCompletion,
} from './opencode';
import {
  isArgonBridgeModel,
  executeArgonCompletion,
  discoverLanguageServer,
} from './argonBridge';
import {
  resolveGeminiStudioModel,
  executeGeminiStudioCompletion,
  getGeminiStudioKeys,
} from './geminiStudio';
import {
  getLocalOpenAIBaseUrl,
  executeLocalOpenAICompletion,
} from './localOpenAI';
import { logUpstreamEvent } from './proxyLogs';

function scheduleUpstreamLog(entry: Parameters<typeof logUpstreamEvent>[0]) {
  const task = () => logUpstreamEvent(entry).catch(() => {});
  try {
    if (typeof after === 'function') {
      after(task);
    } else {
      task();
    }
  } catch {
    task();
  }
}

const UPSTREAM_URLS = [
  'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
  'https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
];

const MAX_429_ACCOUNT_FAILOVERS = 2;

function isGenuineRateLimit429(res: Response, errText: string): boolean {
  if (res.headers.get('retry-after')) return true;
  return /retryDelay|RATE_LIMIT_EXCEEDED|QUOTA_EXCEEDED|RESOURCE_EXHAUSTED|MODEL_CAPACITY_EXHAUSTED|No capacity available|quota/i.test(
    errText
  );
}

export function checkAuth(req: NextRequest): boolean {
  const proxyKey = process.env.PROXY_API_KEY;
  if (!proxyKey) return true;
  const authHeader = req.headers.get('authorization') || '';
  const customKey = req.headers.get('api-key') || req.headers.get('x-api-key') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : customKey.trim();
  return token === proxyKey.trim();
}

export async function handleOptions() {
  return new NextResponse(null, {
    status: 200,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, api-key, x-api-key, x-chat-id, x-character-name, x-disable-memory',
    },
  });
}

export async function handleChatCompletions(req: NextRequest) {
  if (!checkAuth(req)) {
    return NextResponse.json(
      { error: { message: 'Invalid or missing Proxy API Key.', type: 'invalid_request_error', code: 'unauthorized' } },
      {
        status: 401,
        headers: { 'Access-Control-Allow-Origin': '*' },
      }
    );
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: { message: 'Invalid JSON request body.' } },
      { status: 400, headers: { 'Access-Control-Allow-Origin': '*' } }
    );
  }

  const stream = body.stream === true;
  const requestedModel = (body.model || 'gemini-3.7-flash').trim();
  const isCardExport = isCardExporterModel(requestedModel);
  const openCodeResolved = isCardExport ? null : resolveOpenCodeModel(requestedModel);
  const geminiStudioResolved =
    isCardExport || openCodeResolved || getGeminiStudioKeys().length === 0
      ? null
      : resolveGeminiStudioModel(requestedModel);
  const isExplicitLocal = /^local\//i.test(requestedModel);
  const localOpenAIBaseUrl =
    isCardExport || openCodeResolved || geminiStudioResolved ? null : await getLocalOpenAIBaseUrl();
  const resolved =
    isCardExport || openCodeResolved || geminiStudioResolved || isExplicitLocal
      ? null
      : resolveWireModel(requestedModel);

  const shouldRouteLocalOpenAI =
    Boolean(localOpenAIBaseUrl) &&
    !isCardExport &&
    !openCodeResolved &&
    !geminiStudioResolved &&
    (isExplicitLocal || !resolved || getAccounts().length === 0);

  if (!isCardExport && !openCodeResolved && !geminiStudioResolved && !shouldRouteLocalOpenAI && !resolved) {
    return NextResponse.json(
      {
        error: {
          message: `[Model Not Found]: '${requestedModel}' is not a valid or supported model on Antigravity Proxy. Supported models: card-exporter, gemini-4-helium, gemini-4-helium-low, gemini-4-helium-medium, gemini-4-helium-high, gemini-4-helium-xhigh, gemini-4-hydrogen, gemini-4-neon, kars-hydrogen, kars-argon, argon-low, argon-medium, argon-high, gemini-3.8-flash, gemini-3.8-flash-search, gemini-3.8-flash-web, gemini-3.7-flash, gemini-3.7-flash-search, gemini-3.7-flash-web, gemini-3.1-pro, gemini-3.1-pro-search, gemini-3.1-pro-web, gemini-3.1-pro-low, gemini-3.1-pro-fast, claude-sonnet-4-6, claude-sonnet-4-6-low, claude-sonnet-4-6-fast, claude-opus-4-6-thinking, claude-opus-4-6-low, claude-opus-4-6-fast, big-pickle, big-pickle-fast, beam-free, beam-free-fast, flint-40b-free, flint-40b-free-fast, mimo-v2.6-flash-free, mimo-v2.6-flash-free-fast, nemotron-3.5-super-vl-free, nemotron-3.5-super-vl-free-fast, nemotron-3.5-lightning-free, nemotron-3.5-lightning-free-fast, deepseek-v4.1-flash-free, deepseek-v4.1-flash-free-fast, glm-5.3-flash-free, glm-5.3-flash-free-fast, iceman-free, iceman-free-fast, inkling-2-small-free, inkling-2-small-free-fast.`,
          type: 'invalid_request_error',
          param: 'model',
          code: 'model_not_found',
          requested_model: requestedModel,
          available_models: [
            'card-exporter',
            'gemini-4-helium',
            'gemini-4-helium-low',
            'gemini-4-helium-medium',
            'gemini-4-helium-high',
            'gemini-4-helium-xhigh',
            'gemini-4-hydrogen',
            'gemini-4-neon',
            'kars-hydrogen',
            'kars-argon',
            'argon-low',
            'argon-medium',
            'argon-high',
            'gemini-3.8-flash',
            'gemini-3.8-flash-search',
            'gemini-3.8-flash-web',
            'gemini-3.8-flash-high',
            'gemini-3.8-flash-max',
            'gemini-3.8-flash-medium',
            'gemini-3.8-flash-low',
            'gemini-3.8-flash-fast',
            'gemini-3.7-flash',
            'gemini-3.7-flash-search',
            'gemini-3.7-flash-web',
            'gemini-3.7-flash-high',
            'gemini-3.7-flash-max',
            'gemini-3.7-flash-medium',
            'gemini-3.7-flash-low',
            'gemini-3.1-pro',
            'gemini-3.1-pro-search',
            'gemini-3.1-pro-web',
            'gemini-3.1-pro-low',
            'gemini-3.1-pro-fast',
            'gemini-3.5-flash',
            'claude-opus-4-6-thinking',
            'claude-opus-4-6-low',
            'claude-opus-4-6-fast',
            'claude-sonnet-4-6',
            'claude-sonnet-4-6-low',
            'claude-sonnet-4-6-fast',
            'big-pickle',
            'big-pickle-fast',
            'beam-free',
            'beam-free-fast',
            'flint-40b-free',
            'flint-40b-free-fast',
            'mimo-v2.6-flash-free',
            'mimo-v2.6-flash-free-fast',
            'nemotron-3.5-super-vl-free',
            'nemotron-3.5-super-vl-free-fast',
            'nemotron-3.5-lightning-free',
            'nemotron-3.5-lightning-free-fast',
            'deepseek-v4.1-flash-free',
            'deepseek-v4.1-flash-free-fast',
            'glm-5.3-flash-free',
            'glm-5.3-flash-free-fast',
            'iceman-free',
            'iceman-free-fast',
            'inkling-2-small-free',
            'inkling-2-small-free-fast',
            'mimo-v2.5-free',
            'space-bunny-free',
            'snow-bunny',
            'cat-jam-free',
            'longcat-2.5-preview-free',
            'step-5-preview-free',
            'nemotron-3-ultra-free',
            'ling-3.0-flash-fin-free'
          ]
        }
      },
      { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } }
    );
  }

  const modelId = requestedModel;

  // Extract raw system text & latest user text for background logging
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let rawSystemText = '';
  let latestUserText = '';

  for (const m of messages) {
    if (!m) continue;
    let t = typeof m.content === 'string' ? m.content : '';
    if (Array.isArray(m.content)) {
      t = m.content.map((p: any) => (typeof p === 'string' ? p : p?.text || '')).join('\n');
    }
    t = t.trim();
    if (m.role === 'system') {
      rawSystemText = rawSystemText ? `${rawSystemText}\n\n${t}` : t;
    } else if (m.role === 'user') {
      latestUserText = t;
    }
  }

  // Background passive session identification (for Logged Chats dashboard tab only)
  let currentChatId: string | null = null;
  let sessionPromise: Promise<any> | null = null;
  const disableMemory = req.headers.get('x-disable-memory') === 'true' || body.disable_memory === true;

  try {
    const { characterId, characterName, chatId, sessionTitle } = deriveChatFingerprint(
      messages,
      rawSystemText,
      req.headers
    );
    currentChatId = chatId;
    if (!disableMemory) {
      // Non-blocking: execute session lookup in the background parallel to Google call
      sessionPromise = getOrCreateChatSession(chatId, characterId, characterName, sessionTitle).then(s => {
        if (rawSystemText && s) s.systemPrompt = rawSystemText;
        return s;
      }).catch(err => {
        console.warn('Memory engine non-blocking warning:', err);
        return null;
      });
    }
  } catch (memErr) {
    console.warn('Memory fingerprint non-blocking warning:', memErr);
  }

  // Check for Card Exporter Virtual Utility Model (0 quota, instant character card extraction)
  if (isCardExport) {
    const cardOutput = exportCharacterCard(messages, rawSystemText, req.headers);

    // Record card export into session asynchronously for visibility in dashboard
    if (sessionPromise) {
      const cardInjectedLore = extractInjectedLore(messages, rawSystemText);
      const recordTask = async () => {
        try {
          const session = await sessionPromise;
          if (session) {
            await recordTurnsIntoSession(session, messages, cardOutput, undefined, cardInjectedLore, undefined);
          }
        } catch {}
      };
      try {
        if (typeof after === 'function') {
          after(recordTask);
        } else {
          recordTask().catch(() => {});
        }
      } catch {
        recordTask().catch(() => {});
      }
    }

    if (body.stream === false || body.stream === 'false') {
      return buildImmediateCommandJsonResponse(cardOutput, modelId);
    } else {
      return buildImmediateCommandStreamResponse(cardOutput, modelId);
    }
  }

  // Check for In-Chat Roleplay Control Commands (<MYSETTINGS>, <GENSETTINGS>, <SET: ...>, <RESET_SETTINGS>, <ENABLE: ...>, <DISABLE: ...>)
  const inChatCmd = detectInChatCommand(latestUserText);
  if (inChatCmd) {
    const menuOutput = await executeInChatCommand(inChatCmd);

    // Record command exchange into session asynchronously for visibility in dashboard
    if (sessionPromise) {
      const recordTask = async () => {
        try {
          const session = await sessionPromise;
          if (session) {
            await recordTurnsIntoSession(session, messages, menuOutput, undefined, undefined, undefined);
          }
        } catch {}
      };
      try {
        if (typeof after === 'function') {
          after(recordTask);
        } else {
          recordTask().catch(() => {});
        }
      } catch {
        recordTask().catch(() => {});
      }
    }

    if (body.stream) {
      return buildImmediateCommandStreamResponse(menuOutput, modelId);
    } else {
      return buildImmediateCommandJsonResponse(menuOutput, modelId);
    }
  }

  // ROUTE TO OPENCODE FREE MODELS IF MATCHED
  if (openCodeResolved) {
    const turnCount = Math.max(1, messages.filter(m => m && m.role === 'user').length);
    const bypassInjections = body.bypass_injections === true || req.headers.get('x-bypass-injections') === 'true';
    const { userInjectionsText: rawUserInj, systemInjectionsText: rawSysInj, attachedInjections: rawAttachedInj } = await getActiveInjectionsFormatted(turnCount);
    const userInjectionsText = bypassInjections ? '' : rawUserInj;
    const systemInjectionsText = bypassInjections ? '' : rawSysInj;
    const attachedInjections = bypassInjections ? [] : rawAttachedInj;
    const injectedLore = extractInjectedLore(messages, rawSystemText);

    // Sanitize past in-chat settings commands and proxy menu outputs from upstream wire history
    const sanitizedMessages = messages.filter(m => {
      if (!m) return false;
      const text = typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.map((p: any) => p?.text || '').join('\n') : '');
      if (m.role === 'user' && detectInChatCommand(text)) return false;
      if (m.role === 'assistant' && (
        text.includes('[ANTIGRAVITY PROXY SETTINGS MENU]') ||
        text.includes('[ANTIGRAVITY ROLEPLAY GENERATION SETTINGS]') ||
        text.includes('[ANTIGRAVITY ROLEPLAY COMMANDS & SETTINGS GUIDE]') ||
        text.includes('[ANTIGRAVITY ROLEPLAY SAMPLING]') ||
        text.includes('[ANTIGRAVITY ROLEPLAY COMMANDS GUIDE]') ||
        text.startsWith('⚙️ [ANTIGRAVITY PROXY SETTINGS MENU]') ||
        text.startsWith('⚙️ [ANTIGRAVITY ROLEPLAY GENERATION SETTINGS]') ||
        text.startsWith('⚙️ [ANTIGRAVITY ROLEPLAY SAMPLING]') ||
        text.startsWith('📖 [ANTIGRAVITY ROLEPLAY COMMANDS')
      )) return false;
      return true;
    });

    // Apply active prompt injections to messages copy if present
    let preparedMessages = sanitizedMessages.map(m => ({ ...m }));
    if (systemInjectionsText && systemInjectionsText.trim()) {
      const firstSys = preparedMessages.find(m => m.role === 'system');
      if (firstSys) {
        if (typeof firstSys.content === 'string') {
          firstSys.content = `${firstSys.content}\n\n${systemInjectionsText.trim()}`;
        } else if (Array.isArray(firstSys.content)) {
          firstSys.content = [...firstSys.content, { type: 'text', text: systemInjectionsText.trim() }];
        } else {
          firstSys.content = systemInjectionsText.trim();
        }
      } else {
        preparedMessages.unshift({ role: 'system', content: systemInjectionsText.trim() });
      }
    }
    if (userInjectionsText && userInjectionsText.trim()) {
      for (let i = preparedMessages.length - 1; i >= 0; i--) {
        if (preparedMessages[i].role === 'user') {
          if (typeof preparedMessages[i].content === 'string') {
            preparedMessages[i].content = `${preparedMessages[i].content}\n\n${userInjectionsText.trim()}`;
          } else if (Array.isArray(preparedMessages[i].content)) {
            const arr = [...preparedMessages[i].content];
            let lastTextPart: any = null;
            for (let j = arr.length - 1; j >= 0; j--) {
              if (arr[j] && (typeof arr[j] === 'string' || (arr[j].type === 'text' && typeof arr[j].text === 'string'))) {
                lastTextPart = arr[j];
                break;
              }
            }
            if (lastTextPart) {
              if (typeof lastTextPart === 'string') {
                const idx = arr.lastIndexOf(lastTextPart);
                arr[idx] = `${lastTextPart}\n\n${userInjectionsText.trim()}`;
              } else {
                lastTextPart.text = `${lastTextPart.text}\n\n${userInjectionsText.trim()}`;
              }
            } else {
              arr.push({ type: 'text', text: userInjectionsText.trim() });
            }
            preparedMessages[i].content = arr;
          } else {
            preparedMessages[i].content = userInjectionsText.trim();
          }
          break;
        }
      }
    }

    let resolveOpenCodeDone: () => void;
    const openCodeDonePromise = new Promise<void>(resolve => {
      resolveOpenCodeDone = resolve;
    });

    let openCodeContent = '';
    let openCodeThinking = '';

    if (sessionPromise) {
      const saveTask = async () => {
        try {
          const timeoutPromise = new Promise<void>(r => setTimeout(r, 55000));
          await Promise.race([openCodeDonePromise, timeoutPromise]);
          const session = await sessionPromise;
          if (session && (openCodeContent || openCodeThinking)) {
            await recordTurnsIntoSession(
              session,
              messages,
              openCodeContent,
              openCodeThinking || undefined,
              injectedLore,
              attachedInjections
            );
          }
        } catch {}
      };
      try {
        if (typeof after === 'function') {
          after(saveTask);
        } else {
          saveTask().catch(() => {});
        }
      } catch {
        saveTask().catch(() => {});
      }
    }

    try {
      const res = await executeOpenCodeCompletion({
        body: { ...body, messages: preparedMessages },
        modelId: requestedModel,
        resolvedModel: openCodeResolved,
        onFinish: (content, thinking) => {
          openCodeContent = content;
          openCodeThinking = thinking;
        },
        onStreamDone: () => {
          resolveOpenCodeDone!();
        }
      });
      // If response is not an active SSE stream (e.g. upstream error or non-streaming json), unblock saveTask immediately
      if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) {
        resolveOpenCodeDone!();
      }
      return res;
    } catch (err) {
      resolveOpenCodeDone!();
      throw err;
    }
  }

  // ROUTE TO GOOGLE AI STUDIO KEY POOL IF MATCHED (e.g. gemini-4-hydrogen)
  if (geminiStudioResolved) {
    const turnCount = Math.max(1, messages.filter(m => m && m.role === 'user').length);
    const bypassInjections = body.bypass_injections === true || req.headers.get('x-bypass-injections') === 'true';
    const { userInjectionsText: rawUserInj, systemInjectionsText: rawSysInj, attachedInjections: rawAttachedInj } = await getActiveInjectionsFormatted(turnCount);
    const userInjectionsText = bypassInjections ? '' : rawUserInj;
    const systemInjectionsText = bypassInjections ? '' : rawSysInj;
    const attachedInjections = bypassInjections ? [] : rawAttachedInj;
    const injectedLore = extractInjectedLore(messages, rawSystemText);

    const clampedHeader = req.headers.get('x-clamped-context') === 'true';
    const clampedContext = clampedHeader || body.clamped_context === true || body.clampedContext === true;

    let resolveStudioDone: () => void;
    const studioDonePromise = new Promise<void>(resolve => {
      resolveStudioDone = resolve;
    });

    let studioContent = '';
    let studioThinking = '';

    if (sessionPromise) {
      const saveTask = async () => {
        try {
          const timeoutPromise = new Promise<void>(r => setTimeout(r, 55000));
          await Promise.race([studioDonePromise, timeoutPromise]);
          const session = await sessionPromise;
          if (session && (studioContent || studioThinking)) {
            await recordTurnsIntoSession(
              session,
              messages,
              studioContent,
              studioThinking || undefined,
              injectedLore,
              attachedInjections
            );
          }
        } catch {}
      };
      try {
        if (typeof after === 'function') {
          after(saveTask);
        } else {
          saveTask().catch(() => {});
        }
      } catch {
        saveTask().catch(() => {});
      }
    }

    try {
      const res = await executeGeminiStudioCompletion({
        body,
        modelId: requestedModel,
        resolved: geminiStudioResolved,
        userInjectionsText,
        systemInjectionsText,
        clampedContext,
        stream,
        onFinish: (content, thinking) => {
          studioContent = content;
          studioThinking = thinking;
        },
        onStreamDone: () => {
          resolveStudioDone!();
        },
      });
      if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) {
        resolveStudioDone!();
      }
      return res;
    } catch (err) {
      resolveStudioDone!();
      throw err;
    }
  }

  // ROUTE TO LOCAL OPENAI UPSTREAM BRIDGE IF CONFIGURED (e.g. http://127.0.0.1:2048/v1 via tunnel)
  if (shouldRouteLocalOpenAI && localOpenAIBaseUrl) {
    const turnCount = Math.max(1, messages.filter(m => m && m.role === 'user').length);
    const bypassInjections = body.bypass_injections === true || req.headers.get('x-bypass-injections') === 'true';
    const { userInjectionsText: rawUserInj, systemInjectionsText: rawSysInj, attachedInjections: rawAttachedInj } = await getActiveInjectionsFormatted(turnCount);
    const userInjectionsText = bypassInjections ? '' : rawUserInj;
    const systemInjectionsText = bypassInjections ? '' : rawSysInj;
    const attachedInjections = bypassInjections ? [] : rawAttachedInj;
    const injectedLore = extractInjectedLore(messages, rawSystemText);

    let resolveLocalDone: () => void;
    const localDonePromise = new Promise<void>(resolve => {
      resolveLocalDone = resolve;
    });

    let localContent = '';
    let localThinking = '';

    if (sessionPromise) {
      const saveTask = async () => {
        try {
          const timeoutPromise = new Promise<void>(r => setTimeout(r, 55000));
          await Promise.race([localDonePromise, timeoutPromise]);
          const session = await sessionPromise;
          if (session && (localContent || localThinking)) {
            await recordTurnsIntoSession(
              session,
              messages,
              localContent,
              localThinking || undefined,
              injectedLore,
              attachedInjections
            );
          }
        } catch {}
      };
      try {
        if (typeof after === 'function') {
          after(saveTask);
        } else {
          saveTask().catch(() => {});
        }
      } catch {
        saveTask().catch(() => {});
      }
    }

    try {
      const res = await executeLocalOpenAICompletion({
        baseUrl: localOpenAIBaseUrl,
        body,
        modelId: requestedModel,
        userInjectionsText,
        systemInjectionsText,
        stream,
        onFinish: (content, thinking) => {
          localContent = content;
          localThinking = thinking;
        },
        onStreamDone: () => {
          resolveLocalDone!();
        },
      });
      if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) {
        resolveLocalDone!();
      }
      return res;
    } catch (err) {
      resolveLocalDone!();
      throw err;
    }
  }

  // ROUTE TO GEMINI 4 ARGON BRIDGE IF MATCHED AND LANGUAGE SERVER AVAILABLE
  if (isArgonBridgeModel(requestedModel)) {
    const lsInfo = discoverLanguageServer();
    if (lsInfo) {
      const turnCount = Math.max(1, messages.filter(m => m && m.role === 'user').length);
      const bypassInjections = body.bypass_injections === true || req.headers.get('x-bypass-injections') === 'true';
      const { userInjectionsText: rawUserInj, systemInjectionsText: rawSysInj, attachedInjections: rawAttachedInj } = await getActiveInjectionsFormatted(turnCount);
      const userInjectionsText = bypassInjections ? '' : rawUserInj;
      const systemInjectionsText = bypassInjections ? '' : rawSysInj;
      const attachedInjections = bypassInjections ? [] : rawAttachedInj;
      const injectedLore = extractInjectedLore(messages, rawSystemText);

      let resolveArgonDone: () => void;
      const argonDonePromise = new Promise<void>(resolve => {
        resolveArgonDone = resolve;
      });

      let argonContent = '';
      let argonThinking = '';

      if (sessionPromise) {
        const saveTask = async () => {
          try {
            const timeoutPromise = new Promise<void>(r => setTimeout(r, 55000));
            await Promise.race([argonDonePromise, timeoutPromise]);
            const session = await sessionPromise;
            if (session && (argonContent || argonThinking)) {
              await recordTurnsIntoSession(
                session,
                messages,
                argonContent,
                argonThinking || undefined,
                injectedLore,
                attachedInjections
              );
            }
          } catch {}
        };
        try {
          if (typeof after === 'function') {
            after(saveTask);
          } else {
            saveTask().catch(() => {});
          }
        } catch {
          saveTask().catch(() => {});
        }
      }

      try {
        const res = await executeArgonCompletion({
          body,
          modelId: requestedModel,
          userInjectionsText,
          systemInjectionsText,
          onFinish: (content, thinking) => {
            argonContent = content;
            argonThinking = thinking;
          },
          onStreamDone: () => {
            resolveArgonDone!();
          }
        });
        if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) {
          resolveArgonDone!();
        }
        return res;
      } catch (err) {
        resolveArgonDone!();
        throw err;
      }
    }
  }

  const allAccounts = getAccounts();
  const isClaudeModel = resolved.wireModel.includes('claude');
  // Filter out any accounts where Claude 4.6 is deprecated when serving Claude requests so they fail over cleanly to active accounts.
  let accounts = (isClaudeModel && !resolved.isDedicatedCohort)
    ? allAccounts.filter(a => !a.claudeDeprecated)
    : allAccounts;

  // Strictly pin models with targetAccounts, targetAccount, or isDedicatedCohort
  // so they ONLY route through the designated account(s) and never leak/failover to standard pool accounts.
  if (resolved.targetAccounts?.length || resolved.targetAccount || resolved.isDedicatedCohort) {
    let pinnedAccounts: typeof accounts = [];
    if (resolved.targetAccounts?.length) {
      const allowed = new Set(resolved.targetAccounts.map(t => t.toLowerCase().trim()));
      pinnedAccounts = accounts.filter(
        a => allowed.has(a.name.toLowerCase()) || allowed.has(a.id.toLowerCase())
      );
    } else {
      const rawTarget = resolved.targetAccount || process.env.DEDICATED_COHORT_ACCOUNT || process.env.DEDICATED_COHORT_EMAIL || 'acc-8';
      const targetLower = rawTarget.toLowerCase().trim();
      pinnedAccounts = accounts.filter(
        a => a.name.toLowerCase() === targetLower ||
             a.id.toLowerCase() === targetLower ||
             (targetLower.startsWith('account_') && a.id.toLowerCase() === targetLower.replace('account_', 'acc-')) ||
             a.id.toLowerCase() === 'acc-8' ||
             (process.env.DEDICATED_COHORT_EMAIL && a.name.toLowerCase() === process.env.DEDICATED_COHORT_EMAIL.toLowerCase().trim())
      );
    }
    if (pinnedAccounts.length === 0) {
      return NextResponse.json(
        {
          error: {
            message: `[Dedicated Account Required]: Model '${requestedModel}' requires dedicated account(s) (${(resolved.targetAccounts || [resolved.targetAccount || 'acc-8']).join(', ')}), which are not configured in environment variables.`,
            type: 'configuration_error',
            code: 503
          }
        },
        { status: 503, headers: { 'Access-Control-Allow-Origin': '*' } }
      );
    }
    accounts = pinnedAccounts;
  }

  const now = Date.now();
  const availableAccounts = accounts.filter(a => a.cooldownUntil <= now);

  // If all accounts are currently in cooldown, return immediate 429 WITHOUT prematurely hitting Google (which resets the timer)
  if (availableAccounts.length === 0 && accounts.length > 0) {
    const remainingTimes = accounts.map(a => Math.max(1, Math.ceil((a.cooldownUntil - now) / 1000)));
    const minCooldownSec = Math.min(...remainingTimes);
    const refreshTimeStr = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    }).format(new Date(now + minCooldownSec * 1000)) + ' IST';

    const accountBreakdown = accounts.map(a => `${a.name}: Cooldown (${Math.max(1, Math.ceil((a.cooldownUntil - now) / 1000))}s)`).join(' | ');

    return NextResponse.json(
      {
        error: {
          message: `[Proxy Rate Limit]: All Google accounts in pool are cooling down. [${accountBreakdown}]. Refreshing in ${minCooldownSec}s (Ready at ${refreshTimeStr}). Please wait ${minCooldownSec}s before retrying.`,
          type: 'upstream_rate_limit',
          code: 429,
          retry_after: minCooldownSec,
          refresh_in_seconds: minCooldownSec,
          ready_at: refreshTimeStr,
          accounts_status: accounts.map(a => ({
            name: a.name,
            status: 'Cooldown',
            cooldown_remaining_sec: Math.max(1, Math.ceil((a.cooldownUntil - now) / 1000))
          }))
        }
      },
      {
        status: 429,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Retry-After': String(minCooldownSec),
        },
      }
    );
  }

  // Session-Sticky Account Affinity for KV-Cache preservation (falls back to Round-Robin when no chat seed exists)
  const sessionAffinitySeed = currentChatId || rawSystemText || null;
  let primaryAccount: any;
  try {
    primaryAccount = pickAccount(accounts, sessionAffinitySeed);
  } catch {
    primaryAccount = accounts[0];
  }
  const otherAccounts = accounts.filter(a => a.id !== primaryAccount?.id);
  const orderedAccounts = primaryAccount ? [primaryAccount, ...otherAccounts] : accounts;
  const accountsToTry = availableAccounts.length > 0
    ? orderedAccounts.filter(a => availableAccounts.some(avail => avail.id === a.id))
    : orderedAccounts;

  const attemptLogs: { account: string; status: number; error: string }[] = [];
  let rateLimitAccountAttempts = 0;
  let abortPoolRotation = false;
  const turnCount = Math.max(1, messages.filter(m => m && m.role === 'user').length);
  const bypassInjections = body.bypass_injections === true || req.headers.get('x-bypass-injections') === 'true';
  const { userInjectionsText: rawUserInj, systemInjectionsText: rawSysInj, attachedInjections: rawAttachedInj } = await getActiveInjectionsFormatted(turnCount);
  const userInjectionsText = bypassInjections ? '' : rawUserInj;
  const systemInjectionsText = bypassInjections ? '' : rawSysInj;
  const attachedInjections = bypassInjections ? [] : rawAttachedInj;

  for (const account of accountsToTry) {
    try {
      const accessToken = await getAccessToken(account);
      const clampedHeader = (req.headers.get('x-clamped-context') || '').toLowerCase();
      const clampedContext =
        clampedHeader === 'true' ||
        clampedHeader === '1' ||
        clampedHeader === 'yes' ||
        body.clamped_context === true ||
        body.clamped_context === 1 ||
        body.clampedContext === true;

      const envelope = transformOpenAIToAntigravity(
        body,
        resolved,
        account.projectId,
        rawSystemText,
        userInjectionsText,
        systemInjectionsText,
        {
          chatId: currentChatId,
          clampedContext
        }
      );

      let upstreamRes: Response | null = null;
      let activeEnvelope = envelope;
      for (const upstreamUrl of UPSTREAM_URLS) {
        try {
          let res = await fetch(upstreamUrl, {
            method: 'POST',
            headers: getAntigravityHeaders(accessToken, 'text/event-stream', activeEnvelope.model),
            body: JSON.stringify(activeEnvelope),
          });

          // If daily-cloudcode-pa returns 404 for legacy -tiered model ID, auto-upgrade to -high on same pipe
          if (res.status === 404 && activeEnvelope.model.endsWith('-tiered')) {
            activeEnvelope = {
              ...activeEnvelope,
              project: activeEnvelope.project || 'aicode-consumers',
              model: activeEnvelope.model.replace(/-tiered$/, '-high'),
            };
            res = await fetch(upstreamUrl, {
              method: 'POST',
              headers: getAntigravityHeaders(accessToken, 'text/event-stream', activeEnvelope.model),
              body: JSON.stringify(activeEnvelope),
            });
          }

          if (res.ok) {
            upstreamRes = res;
            break;
          }

          let errText = await res.text();

          // Auto-recovery: If upstream rejects presence_penalty/frequency_penalty with HTTP 400 ("Penalty is not enabled for this model"),
          // dynamically strip penalties from generationConfig and retry immediately on the same upstream pipe without exhausting account quota.
          const isPenaltyError =
            res.status === 400 &&
            /penalt(y|ies)/i.test(errText) &&
            /(not enabled|not supported|unsupported|disabled|invalid|not allowed)/i.test(errText);

          if (
            isPenaltyError &&
            activeEnvelope.request?.generationConfig &&
            (activeEnvelope.request.generationConfig.presencePenalty !== undefined ||
              activeEnvelope.request.generationConfig.frequencyPenalty !== undefined)
          ) {
            console.warn(
              `[Auto-Recovery]: Upstream rejected penalties for model '${activeEnvelope.model}' on ${upstreamUrl}. Stripping penalties and retrying immediately...`
            );
            delete activeEnvelope.request.generationConfig.presencePenalty;
            delete activeEnvelope.request.generationConfig.frequencyPenalty;
            delete body.presence_penalty;
            delete body.frequency_penalty;

            res = await fetch(upstreamUrl, {
              method: 'POST',
              headers: getAntigravityHeaders(accessToken, 'text/event-stream', activeEnvelope.model),
              body: JSON.stringify(activeEnvelope),
            });

            if (res.ok) {
              upstreamRes = res;
              break;
            }
            errText = await res.text();
          }

          if (res.status === 429) {
            const retryAfterHeader = res.headers.get('retry-after');
            if (!isGenuineRateLimit429(res, errText)) {
              scheduleUpstreamLog({
                provider: 'cloudcode-pa',
                model: requestedModel,
                wireModel: activeEnvelope.model,
                accountOrKey: account.name,
                status: 429,
                trapFlagged: true,
                retryAfterHeader,
                upstreamUrl,
                errorSnippet: errText,
              });
              attemptLogs.push({
                account: account.name,
                status: 429,
                error: `[Aborted Pool Rotation - Suspicious 429 without Retry-After/quota metadata on ${upstreamUrl}]: ${errText.slice(0, 300)}`,
              });
              abortPoolRotation = true;
              break;
            }
            scheduleUpstreamLog({
              provider: 'cloudcode-pa',
              model: requestedModel,
              wireModel: activeEnvelope.model,
              accountOrKey: account.name,
              status: 429,
              trapFlagged: false,
              retryAfterHeader,
              upstreamUrl,
              errorSnippet: errText,
            });
            attemptLogs.push({ account: account.name, status: 429, error: `Rate limited on ${upstreamUrl}: ${errText.slice(0, 300)}` });
            continue;
          } else {
            scheduleUpstreamLog({
              provider: 'cloudcode-pa',
              model: requestedModel,
              wireModel: activeEnvelope.model,
              accountOrKey: account.name,
              status: res.status,
              trapFlagged: false,
              retryAfterHeader: res.headers.get('retry-after'),
              upstreamUrl,
              errorSnippet: errText,
            });
            attemptLogs.push({ account: account.name, status: res.status, error: errText.slice(0, 300) });
            console.warn(`Upstream ${upstreamUrl} returned ${res.status} for model ${resolved.wireModel}: ${errText}`);
            // If primary daily-cloudcode-pa returned 400 or 404 (not rate limit/503), do not fall back to cloudcode-pa with aicode-consumers (which triggers a false 429)
            if (res.status === 400 || res.status === 404) {
              break;
            }
          }
        } catch (e: any) {
          attemptLogs.push({ account: account.name, status: 500, error: e.message || 'Connection error' });
          console.warn(`Error connecting to ${upstreamUrl}:`, e);
        }
      }

      if (!upstreamRes) {
        account.failCount++;
        const hasRateLimit = attemptLogs.some(l => l.account === account.name && (l.status === 429 || l.status === 503));
        if (hasRateLimit && account.cooldownUntil <= Date.now()) {
          account.cooldownUntil = Date.now() + 20000;
        }
        if (abortPoolRotation) {
          break;
        }
        if (hasRateLimit) {
          rateLimitAccountAttempts++;
          if (rateLimitAccountAttempts >= MAX_429_ACCOUNT_FAILOVERS) {
            break;
          }
        }
        continue;
      }

      account.failCount = 0;
      account.cooldownUntil = 0;


      // Streaming response with clean reasoning_content routing for Janitor AI
      if (stream) {
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        const chatcmplId = `chatcmpl-${crypto.randomUUID().slice(0, 8)}`;
        const groundingCollector = createGroundingCollector();

        let fullAssistantContent = '';
        let fullThoughtContent = '';

        let resolveStreamDone: () => void;
        const streamDonePromise = new Promise<void>(resolve => {
          resolveStreamDone = resolve;
        });

        // Register background save task in active request scope before returning response
        if (sessionPromise) {
          const saveTask = async () => {
            try {
              const timeoutPromise = new Promise<void>(r => setTimeout(r, 55000));
              await Promise.race([streamDonePromise, timeoutPromise]);
              const session = await sessionPromise;
              if (session && (fullAssistantContent || fullThoughtContent)) {
                const injectedLore = extractInjectedLore(messages, rawSystemText);
                await recordTurnsIntoSession(
                  session,
                  messages,
                  fullAssistantContent,
                  fullThoughtContent,
                  injectedLore,
                  attachedInjections
                );
              }
            } catch {}
          };
          try {
            if (typeof after === 'function') {
              after(saveTask);
            } else {
              saveTask().catch(() => {});
            }
          } catch {
            saveTask().catch(() => {});
          }
        }

        const customStream = new ReadableStream({
          async start(controller) {
            try {
              const reader = upstreamRes!.body?.getReader();
              if (!reader) {
                controller.close();
                return;
              }

              let buffer = '';

              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';

                for (const line of lines) {
                  if (line.startsWith('data: ')) {
                    try {
                      const parsed = JSON.parse(line.slice(6));
                      const cand = parsed.response?.candidates?.[0];
                      const gm = cand?.groundingMetadata || parsed.response?.groundingMetadata || parsed?.groundingMetadata;
                      if (gm) {
                        recordGroundingMetadata(gm, groundingCollector);
                      }
                      const parts = cand?.content?.parts || [];

                      for (const part of parts) {
                        const isThought = part.thought === true;
                        const text = part.text || '';
                        if (!text) continue;

                        if (isThought) {
                          fullThoughtContent += text;
                          controller.enqueue(
                            encoder.encode(
                              `data: ${JSON.stringify({
                                id: chatcmplId,
                                object: 'chat.completion.chunk',
                                created: Math.floor(Date.now() / 1000),
                                model: modelId,
                                choices: [
                                  {
                                    index: 0,
                                    delta: { reasoning_content: text, reasoning: text },
                                    finish_reason: null,
                                  },
                                ],
                              })}\n\n`
                            )
                          );
                        } else {
                          fullAssistantContent += text;
                          controller.enqueue(
                            encoder.encode(
                              `data: ${JSON.stringify({
                                id: chatcmplId,
                                object: 'chat.completion.chunk',
                                created: Math.floor(Date.now() / 1000),
                                model: modelId,
                                choices: [
                                  {
                                    index: 0,
                                    delta: { content: text },
                                    finish_reason: null,
                                  },
                                ],
                              })}\n\n`
                            )
                          );
                        }
                      }
                    } catch {}
                  }
                }
              }

              // Flush TextDecoder & drain any remaining buffer content on stream EOF before closing
              buffer += decoder.decode();
              if (buffer.trim()) {
                const remainingLines = buffer.split('\n');
                for (const line of remainingLines) {
                  if (line.startsWith('data: ')) {
                    try {
                      const parsed = JSON.parse(line.slice(6));
                      const cand = parsed.response?.candidates?.[0];
                      const gm = cand?.groundingMetadata || parsed.response?.groundingMetadata || parsed?.groundingMetadata;
                      if (gm) {
                        recordGroundingMetadata(gm, groundingCollector);
                      }
                      const parts = cand?.content?.parts || [];

                      for (const part of parts) {
                        const isThought = part.thought === true;
                        const text = part.text || '';
                        if (!text) continue;

                        if (isThought) {
                          fullThoughtContent += text;
                          controller.enqueue(
                            encoder.encode(
                              `data: ${JSON.stringify({
                                id: chatcmplId,
                                object: 'chat.completion.chunk',
                                created: Math.floor(Date.now() / 1000),
                                model: modelId,
                                choices: [
                                  {
                                    index: 0,
                                    delta: { reasoning_content: text, reasoning: text },
                                    finish_reason: null,
                                  },
                                ],
                              })}\n\n`
                            )
                          );
                        } else {
                          fullAssistantContent += text;
                          controller.enqueue(
                            encoder.encode(
                              `data: ${JSON.stringify({
                                id: chatcmplId,
                                object: 'chat.completion.chunk',
                                created: Math.floor(Date.now() / 1000),
                                model: modelId,
                                choices: [
                                  {
                                    index: 0,
                                    delta: { content: text },
                                    finish_reason: null,
                                  },
                                ],
                              })}\n\n`
                            )
                          );
                        }
                      }
                    } catch {}
                  }
                }
                buffer = '';
              }

              const sourcesMarkdown = formatGroundingMarkdown(groundingCollector);
              if (sourcesMarkdown) {
                fullAssistantContent += sourcesMarkdown;
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({
                      id: chatcmplId,
                      object: 'chat.completion.chunk',
                      created: Math.floor(Date.now() / 1000),
                      model: modelId,
                      choices: [
                        {
                          index: 0,
                          delta: { content: sourcesMarkdown },
                          finish_reason: null,
                        },
                      ],
                    })}\n\n`
                  )
                );
              }

              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    id: chatcmplId,
                    object: 'chat.completion.chunk',
                    created: Math.floor(Date.now() / 1000),
                    model: modelId,
                    choices: [
                      {
                        index: 0,
                        delta: {},
                        finish_reason: 'stop',
                      },
                    ],
                  })}\n\n`
                )
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            } catch (err) {
              controller.error(err);
            } finally {
              resolveStreamDone!();
            }
          },
          cancel() {
            resolveStreamDone!();
          }
        });

        return new NextResponse(customStream, {
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no',
            Connection: 'keep-alive',
            'Access-Control-Allow-Origin': '*',
          },
        });
      }

      // Non-streaming JSON response
      const rawText = await upstreamRes.text();
      let contentText = '';
      let thoughtText = '';
      const groundingCollector = createGroundingCollector();

      const lines = rawText.split('\n');
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const parsed = JSON.parse(line.slice(6));
            const cand = parsed.response?.candidates?.[0];
            const gm = cand?.groundingMetadata || parsed.response?.groundingMetadata || parsed?.groundingMetadata;
            if (gm) {
              recordGroundingMetadata(gm, groundingCollector);
            }
            const parts = cand?.content?.parts || [];
            for (const part of parts) {
              if (part.thought) thoughtText += part.text || '';
              else contentText += part.text || '';
            }
          } catch {}
        }
      }

      const sourcesMarkdown = formatGroundingMarkdown(groundingCollector);
      if (sourcesMarkdown && !contentText.includes(sourcesMarkdown.trim())) {
        const trimmed = contentText.trimEnd();
        contentText = trimmed ? `${trimmed}\n\n${sourcesMarkdown.trimStart()}` : sourcesMarkdown.trimStart();
      }

      if (contentText.includes('is no longer available') && contentText.includes('switch to Claude')) {
        account.claudeDeprecated = true;
        attemptLogs.push({ account: account.name, status: 410, error: contentText.trim() });
        continue;
      }

      // Record asynchronously into memory with dynamic Lorebary injections & proxy prompt injections
      if (sessionPromise) {
        const saveTask = async () => {
          try {
            const session = await sessionPromise;
            if (session) {
              const injectedLore = extractInjectedLore(messages, rawSystemText);
              await recordTurnsIntoSession(session, messages, contentText, thoughtText, injectedLore, attachedInjections);
            }
          } catch {}
        };
        try {
          if (typeof after === 'function') {
            after(saveTask);
          } else {
            saveTask().catch(() => {});
          }
        } catch {
          saveTask().catch(() => {});
        }
      }

      return NextResponse.json(
        {
          id: `chatcmpl-${crypto.randomUUID().slice(0, 8)}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: modelId,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: contentText,
                reasoning_content: thoughtText.trim() || undefined,
                reasoning: thoughtText.trim() || undefined,
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        },
        {
          headers: {
            'Access-Control-Allow-Origin': '*',
          },
        }
      );
    } catch (err: any) {
      attemptLogs.push({ account: account.name, status: 500, error: err.message || 'Execution error' });
      console.error(`Attempt failed on ${account.name}:`, err.message);
    }
  }

  const lastErr = attemptLogs[attemptLogs.length - 1];
  const allRateLimits = attemptLogs.length > 0 && attemptLogs.every(l => l.status === 429 || l.status === 503);

  // If upstream explicitly rejected the model/payload with 400, 404, etc., return the exact upstream error
  if (!allRateLimits && lastErr && lastErr.status !== 429) {
    const isArgon = resolved.wireModel.includes('argon');
    const customNotice = (lastErr.status === 404 && isArgon)
      ? ` Note: Gemini 4 Argon requires an active Antigravity Language Server session. Please ensure Antigravity IDE is running on your host machine.`
      : '';
    return NextResponse.json(
      {
        error: {
          message: `[Upstream Error]: Request for model '${requestedModel}' failed with HTTP ${lastErr.status}: ${lastErr.error}.${customNotice}`,
          type: 'upstream_error',
          code: lastErr.status,
          model: requestedModel,
          wire_model: resolved.wireModel,
          attempt_history: attemptLogs
        }
      },
      {
        status: lastErr.status >= 400 && lastErr.status < 600 ? lastErr.status : 502,
        headers: { 'Access-Control-Allow-Origin': '*' }
      }
    );
  }

  const endNow = Date.now();
  const remainingTimes = accounts.map(a => Math.max(1, Math.ceil((a.cooldownUntil - endNow) / 1000)));
  const minCooldownSec = Math.min(...remainingTimes);
  const refreshTimeStr = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  }).format(new Date(endNow + minCooldownSec * 1000)) + ' IST';

  const accountsSummary = accounts.map(a => {
    const sec = Math.max(1, Math.ceil((a.cooldownUntil - endNow) / 1000));
    return `${a.name}: Cooldown (${sec}s)`;
  }).join(' | ');

  return NextResponse.json(
    {
      error: {
        message: `[Proxy Rate Limit]: All Google accounts in pool rate-limited. [${accountsSummary}]. Earliest account ready in ${minCooldownSec}s at ${refreshTimeStr}.`,
        type: 'upstream_rate_limit',
        code: 429,
        retry_after: minCooldownSec,
        refresh_in_seconds: minCooldownSec,
        ready_at: refreshTimeStr,
        attempt_history: attemptLogs,
        accounts_status: accounts.map(a => ({
          name: a.name,
          cooldown_remaining_sec: Math.max(1, Math.ceil((a.cooldownUntil - endNow) / 1000))
        }))
      }
    },
    {
      status: 429,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Retry-After': String(minCooldownSec),
      },
    }
  );
}

function buildImmediateCommandStreamResponse(content: string, modelId: string) {
  const encoder = new TextEncoder();
  const id = `chatcmpl-cmd-${crypto.randomUUID().slice(0, 8)}`;
  const created = Math.floor(Date.now() / 1000);

  const customStream = new ReadableStream({
    start(controller) {
      const chunk1 = {
        id,
        object: 'chat.completion.chunk',
        created,
        model: modelId,
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content },
            finish_reason: null,
          },
        ],
      };
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk1)}\n\n`));

      const chunkDone = {
        id,
        object: 'chat.completion.chunk',
        created,
        model: modelId,
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: 'stop',
          },
        ],
      };
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunkDone)}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });

  return new NextResponse(customStream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

function buildImmediateCommandJsonResponse(content: string, modelId: string) {
  return NextResponse.json(
    {
      id: `chatcmpl-cmd-${crypto.randomUUID().slice(0, 8)}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: modelId,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content,
          },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: Math.max(1, Math.floor(content.length / 4)),
        total_tokens: 10 + Math.max(1, Math.floor(content.length / 4)),
      },
    },
    {
      headers: {
        'Access-Control-Allow-Origin': '*',
      },
    }
  );
}
