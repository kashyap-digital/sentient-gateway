import { PROVIDER_META } from './config.js';

export function sanitizeToolSchema(schema, depth = 0, defs = null) {
  if (!schema || typeof schema !== 'object' || depth > 8) return { type: 'object', properties: {} };
  if (Array.isArray(schema)) return schema.slice(0, 20).map(x => sanitizeToolSchema(x, depth + 1, defs));

  const activeDefs = defs || schema.$defs || schema.definitions || null;
  if (schema.$ref && activeDefs && typeof schema.$ref === 'string') {
    const refName = schema.$ref.split('/').pop();
    if (refName && activeDefs[refName]) {
      return sanitizeToolSchema(activeDefs[refName], depth + 1, activeDefs);
    }
  }

  // Flatten simple nullable anyOf / oneOf: [{type:'string'},{type:'null'}] -> {type:'string'}
  const union = schema.anyOf || schema.oneOf;
  if (Array.isArray(union) && union.length) {
    const nonNull = union.filter(u => u && u.type !== 'null');
    if (nonNull.length >= 1) {
      const merged = { ...nonNull[0] };
      if (schema.description && !merged.description) merged.description = schema.description;
      return sanitizeToolSchema(merged, depth + 1, activeDefs);
    }
  }

  const STRIP_KEYS = new Set(['$schema', '$id', '$comment', '$defs', 'definitions', '$ref', 'additionalProperties', 'strict', 'propertyNames', 'examples', 'default']);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (STRIP_KEYS.has(k)) continue;
    if (k === 'type' && Array.isArray(v)) {
      const nonNullType = v.find(t => t && t !== 'null');
      out.type = nonNullType || 'string';
    } else if (k === 'properties' && v && typeof v === 'object') {
      out.properties = {};
      for (const [pk, pv] of Object.entries(v)) {
        out.properties[pk] = sanitizeToolSchema(pv, depth + 1, activeDefs);
      }
    } else if (k === 'items' && v && typeof v === 'object') {
      out.items = sanitizeToolSchema(v, depth + 1, activeDefs);
    } else {
      out[k] = v;
    }
  }
  if (!out.type && out.properties) out.type = 'object';
  return out;
}

export function normalizeToolCallsInResponse(oai) {
  const choice = oai?.choices?.[0];
  const msg = choice?.message;
  if (!msg || (Array.isArray(msg.tool_calls) && msg.tool_calls.length) || typeof msg.content !== 'string') {
    return oai;
  }

  const xmlMatches = [...msg.content.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi)];
  const fnTagMatches = [...msg.content.matchAll(/<function=([a-zA-Z0-9_.-]+)>\s*([\s\S]*?)\s*<\/function>/gi)];
  if (!xmlMatches.length && !fnTagMatches.length) return oai;

  const parsedCalls = [];
  for (const m of xmlMatches) {
    try {
      const obj = JSON.parse(m[1]);
      if (obj?.name) {
        parsedCalls.push({
          id: `call_${Math.random().toString(36).slice(2, 10)}`,
          type: 'function',
          function: {
            name: String(obj.name),
            arguments: typeof obj.arguments === 'string' ? obj.arguments : JSON.stringify(obj.arguments || obj.input || {})
          }
        });
      }
    } catch {}
  }
  for (const m of fnTagMatches) {
    parsedCalls.push({
      id: `call_${Math.random().toString(36).slice(2, 10)}`,
      type: 'function',
      function: {
        name: String(m[1]),
        arguments: m[2]?.trim() || '{}'
      }
    });
  }

  if (!parsedCalls.length) return oai;
  const cleanedText = msg.content
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<function=[^>]+>[\s\S]*?<\/function>/gi, '')
    .trim();
  return {
    ...oai,
    choices: [{
      ...choice,
      message: {
        ...msg,
        content: cleanedText || null,
        tool_calls: parsedCalls
      },
      finish_reason: 'tool_calls'
    }]
  };
}

const GEMINI_TYPES = new Set(['STRING', 'NUMBER', 'INTEGER', 'BOOLEAN', 'ARRAY', 'OBJECT']);

function cleanSchemaForGemini(schema) {
  const cleaned = sanitizeToolSchema(schema);
  if (!cleaned || typeof cleaned !== 'object') return { type: 'OBJECT', properties: {} };
  const copy = {};
  if (cleaned.type) {
    const rawT = Array.isArray(cleaned.type) ? (cleaned.type.find(t => t !== 'null') || 'string') : cleaned.type;
    const upper = String(rawT).toUpperCase();
    copy.type = GEMINI_TYPES.has(upper) ? upper : 'STRING';
  }
  if (cleaned.description) copy.description = cleaned.description;
  if (Array.isArray(cleaned.enum) && cleaned.enum.length) {
    copy.enum = cleaned.enum.map(String);
    if (!copy.type) copy.type = 'STRING';
  }
  if (cleaned.properties && typeof cleaned.properties === 'object' && Object.keys(cleaned.properties).length > 0) {
    copy.properties = {};
    for (const [k, v] of Object.entries(cleaned.properties)) {
      copy.properties[k] = cleanSchemaForGemini(v);
    }
    if (!copy.type) copy.type = 'OBJECT';
    if (Array.isArray(cleaned.required)) {
      const validReq = cleaned.required.filter(r => r in copy.properties);
      if (validReq.length) copy.required = validReq;
    }
  } else if (copy.type === 'OBJECT') {
    // Gemini rejects OBJECT with empty properties unless omitted or given a dummy optional field
    copy.properties = {};
  }
  if (cleaned.items) copy.items = cleanSchemaForGemini(cleaned.items);
  if (copy.type === 'ARRAY' && !copy.items) copy.items = { type: 'STRING' };
  if (!copy.type) copy.type = 'STRING';
  return copy;
}

export function sanitizeOpenAIPayload(payload, model, providerMeta) {
  const messages = (payload.messages || []).map(m => {
    const role = m.role === 'developer' ? 'system' : m.role;
    let content = m.content;
    if (Array.isArray(content)) {
      content = content.map(part => {
        if (!part || typeof part !== 'object') return part;
        const { cache_control, ...rest } = part;
        return rest;
      });
    }
    const cleaned = { role, content };
    if (m.name) cleaned.name = m.name;
    if (m.tool_calls) cleaned.tool_calls = m.tool_calls;
    if (m.tool_call_id) cleaned.tool_call_id = m.tool_call_id;
    return cleaned;
  });

  const out = {
    model,
    messages,
    stream: Boolean(payload.stream)
  };

  if (payload.max_tokens !== undefined) out.max_tokens = payload.max_tokens;
  if (payload.max_completion_tokens !== undefined && out.max_tokens === undefined) {
    out.max_tokens = payload.max_completion_tokens;
  }
  if (!payload._stripOptional) {
    if (payload.temperature !== undefined) out.temperature = payload.temperature;
    if (payload.top_p !== undefined) out.top_p = payload.top_p;
    if (payload.stop !== undefined) out.stop = payload.stop;
    if (payload.response_format !== undefined) out.response_format = payload.response_format;
  }

  if (providerMeta.supportsTools && Array.isArray(payload.tools) && payload.tools.length) {
    out.tools = payload.tools.map(t => {
      if (t.type !== 'function' || !t.function) return t;
      const { strict, ...fnRest } = t.function;
      return {
        type: 'function',
        function: {
          ...fnRest,
          parameters: sanitizeToolSchema(fnRest.parameters)
        }
      };
    });
    if (payload.tool_choice !== undefined && !payload._stripOptional) {
      out.tool_choice = payload.tool_choice;
    }
  }

  return out;
}

function openAIToGeminiRequest(payload) {
  const systemParts = [];
  const contents = [];

  for (const m of payload.messages || []) {
    if (m.role === 'system' || m.role === 'developer') {
      const txt = typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content) ? m.content.map(p => p.text || '').join('\n') : '';
      if (txt) systemParts.push({ text: txt });
      continue;
    }

    if (m.role === 'tool') {
      let respObj = {};
      try { respObj = JSON.parse(m.content || '{}'); } catch { respObj = { result: String(m.content || '') }; }
      contents.push({
        role: 'user',
        parts: [{
          functionResponse: {
            name: m.name || m.tool_call_id || 'tool',
            response: respObj
          }
        }]
      });
      continue;
    }

    const role = m.role === 'assistant' ? 'model' : 'user';
    const parts = [];
    if (typeof m.content === 'string' && m.content) {
      parts.push({ text: m.content });
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'text' && p.text) parts.push({ text: p.text });
        else if (p.type === 'image_url' && p.image_url?.url?.startsWith('data:')) {
          const match = p.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
          if (match) {
            parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
          }
        }
      }
    }
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        let args = {};
        try { args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}; } catch {}
        parts.push({
          functionCall: {
            name: tc.function?.name || 'tool',
            args
          }
        });
      }
    }
    if (parts.length) contents.push({ role, parts });
  }

  const req = { contents };
  if (systemParts.length) {
    req.systemInstruction = { parts: systemParts };
  }

  const generationConfig = {};
  if (payload.max_tokens !== undefined) generationConfig.maxOutputTokens = payload.max_tokens;
  if (payload.temperature !== undefined) generationConfig.temperature = payload.temperature;
  if (payload.top_p !== undefined) generationConfig.topP = payload.top_p;
  if (Array.isArray(payload.stop)) generationConfig.stopSequences = payload.stop;
  if (Object.keys(generationConfig).length) req.generationConfig = generationConfig;

  if (Array.isArray(payload.tools) && payload.tools.length) {
    req.tools = [{
      functionDeclarations: payload.tools
        .filter(t => t.type === 'function' && t.function)
        .map(t => ({
          name: t.function.name,
          description: t.function.description || '',
          parameters: cleanSchemaForGemini(t.function.parameters)
        }))
    }];
  }

  return req;
}

function geminiToOpenAIResponse(gem, model) {
  const candidate = gem?.candidates?.[0] || {};
  const parts = candidate.content?.parts || [];
  const textParts = [];
  const toolCalls = [];

  for (const p of parts) {
    if (p.text) textParts.push(p.text);
    if (p.functionCall) {
      toolCalls.push({
        id: `call_${Math.random().toString(36).slice(2, 10)}`,
        type: 'function',
        function: {
          name: p.functionCall.name,
          arguments: JSON.stringify(p.functionCall.args || {})
        }
      });
    }
  }

  const message = {
    role: 'assistant',
    content: textParts.length ? textParts.join('') : null
  };
  if (toolCalls.length) message.tool_calls = toolCalls;

  let finishReason = 'stop';
  if (toolCalls.length) finishReason = 'tool_calls';
  else if (candidate.finishReason === 'MAX_TOKENS') finishReason = 'length';

  return {
    id: `chatcmpl-gem-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message,
      finish_reason: finishReason
    }],
    usage: {
      prompt_tokens: gem?.usageMetadata?.promptTokenCount || 0,
      completion_tokens: gem?.usageMetadata?.candidatesTokenCount || 0,
      total_tokens: gem?.usageMetadata?.totalTokenCount || 0
    }
  };
}

function geminiSSEToOpenAISSE(gemReadable, model) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const id = `chatcmpl-gem-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  let buffer = '';
  let toolIndex = 0;

  return new ReadableStream({
    async start(controller) {
      const reader = gemReadable.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) continue;
            const jsonStr = line.slice(5).trim();
            if (!jsonStr || jsonStr === '[DONE]') continue;

            let gem;
            try { gem = JSON.parse(jsonStr); } catch { continue; }
            const candidate = gem?.candidates?.[0];
            if (!candidate) continue;

            const parts = candidate.content?.parts || [];
            const delta = {};
            const textChunk = parts.filter(p => p.text).map(p => p.text).join('');
            if (textChunk) delta.content = textChunk;

            const fnParts = parts.filter(p => p.functionCall);
            if (fnParts.length) {
              delta.tool_calls = fnParts.map(p => ({
                index: toolIndex++,
                id: `call_${Math.random().toString(36).slice(2, 10)}`,
                type: 'function',
                function: {
                  name: p.functionCall.name,
                  arguments: JSON.stringify(p.functionCall.args || {})
                }
              }));
            }

            let finishReason = null;
            if (candidate.finishReason === 'STOP') finishReason = fnParts.length ? 'tool_calls' : 'stop';
            else if (candidate.finishReason === 'MAX_TOKENS') finishReason = 'length';

            const oaiChunk = {
              id,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [{
                index: 0,
                delta,
                finish_reason: finishReason
              }]
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(oaiChunk)}\n\n`));
          }
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    }
  });
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function normalizeSSEUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const out = {};
  if (Number.isFinite(usage.prompt_tokens)) out.prompt_tokens = usage.prompt_tokens;
  if (Number.isFinite(usage.completion_tokens)) out.completion_tokens = usage.completion_tokens;
  if (Number.isFinite(usage.total_tokens)) out.total_tokens = usage.total_tokens;
  else if (out.prompt_tokens !== undefined && out.completion_tokens !== undefined) {
    out.total_tokens = out.prompt_tokens + out.completion_tokens;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeSSEFinishReason(reason) {
  if (reason === null || reason === undefined || reason === '') return null;
  const r = String(reason).trim();
  if (r === 'stop' || r === 'length' || r === 'tool_calls' || r === 'content_filter' || r === 'function_call') {
    return r === 'function_call' ? 'tool_calls' : r;
  }
  const lower = r.toLowerCase();
  if (lower === 'max_tokens') return 'length';
  if (lower === 'tool_use') return 'tool_calls';
  if (lower === 'safety' || lower === 'recitation') return 'content_filter';
  if (lower === 'end_turn' || lower === 'complete' || lower === 'completed') return 'stop';
  return 'stop';
}

function normalizeSSEToolCall(tc, fallbackIndex) {
  if (!tc || typeof tc !== 'object') return null;
  const index = Number.isInteger(tc.index) && tc.index >= 0
    ? tc.index
    : (Number.isFinite(Number(tc.index)) && Number(tc.index) >= 0 ? Math.trunc(Number(tc.index)) : fallbackIndex);
  const fnObj = tc.function && typeof tc.function === 'object' ? tc.function : {};
  const name = typeof fnObj.name === 'string'
    ? fnObj.name
    : (typeof tc.name === 'string' ? tc.name : undefined);
  const rawArgs = fnObj.arguments !== undefined ? fnObj.arguments : tc.arguments;
  let args;
  if (typeof rawArgs === 'string') args = rawArgs;
  else if (rawArgs !== undefined && rawArgs !== null) args = JSON.stringify(rawArgs);
  else args = '';

  const out = {
    index,
    function: {
      ...(name ? { name } : {}),
      arguments: args
    }
  };
  if (typeof tc.id === 'string' && tc.id.length > 0) {
    out.id = tc.id;
  } else if (name && index >= 0) {
    out.id = `call_${Math.random().toString(36).slice(2, 10)}_${index}`;
  }
  if (out.id || tc.type === 'function' || name) {
    out.type = 'function';
  }
  return out;
}

function normalizeOpenAISSEChunk(obj, state) {
  if (!obj || typeof obj !== 'object') return null;

  const baseId = typeof obj.id === 'string' && obj.id ? obj.id : state.id;
  const created = Number.isFinite(obj.created) ? Math.trunc(obj.created) : state.created;
  const model = typeof obj.model === 'string' && obj.model ? obj.model : state.model;
  const usage = normalizeSSEUsage(obj.usage);

  // Convert mid-stream upstream error objects into a safe assistant finish event
  // so @ai-sdk/openai-compatible never throws "Invalid ... stream event".
  if (obj.error) {
    if (state.finished) return null;
    state.finished = true;
    const msg = typeof obj.error === 'string'
      ? obj.error
      : (obj.error?.message || JSON.stringify(obj.error));
    return {
      id: baseId,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{
        index: 0,
        delta: {
          role: 'assistant',
          content: `\n\n[Gateway Stream Interrupted: ${String(msg).slice(0, 220)}]`
        },
        finish_reason: 'stop'
      }]
    };
  }

  // Workers AI native SSE payload: { response, tool_calls, usage }
  if (!Array.isArray(obj.choices) && (obj.response !== undefined || Array.isArray(obj.tool_calls))) {
    if (state.finished) {
      return usage ? { id: baseId, object: 'chat.completion.chunk', created, model, choices: [], usage } : null;
    }
    const delta = {};
    if (typeof obj.response === 'string' && obj.response.length > 0) {
      delta.content = obj.response;
    }
    let finishReason = null;
    if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
      const normalizedCalls = obj.tool_calls
        .map((tc, i) => normalizeSSEToolCall(tc, state.toolIndex++))
        .filter(Boolean);
      if (normalizedCalls.length > 0) {
        delta.role = 'assistant';
        delta.tool_calls = normalizedCalls;
        finishReason = 'tool_calls';
        state.finished = true;
      }
    }
    if (Object.keys(delta).length === 0 && !usage && finishReason === null) {
      return null;
    }
    return {
      id: baseId,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: Object.keys(delta).length > 0 || finishReason !== null
        ? [{ index: 0, delta, finish_reason: finishReason }]
        : [],
      ...(usage ? { usage } : {})
    };
  }

  if (!Array.isArray(obj.choices)) return null;

  // Handle usage-only trailing chunk (choices: [])
  if (obj.choices.length === 0) {
    if (!usage) return null;
    return {
      id: baseId,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [],
      usage
    };
  }

  // Drop bogus trailing choice chunks emitted AFTER finish_reason (e.g., gpt-oss-120b empty delta).
  if (state.finished) {
    return usage
      ? { id: baseId, object: 'chat.completion.chunk', created, model, choices: [], usage }
      : null;
  }

  const cleanChoices = [];
  for (let i = 0; i < obj.choices.length; i++) {
    const ch = obj.choices[i];
    if (!ch || typeof ch !== 'object') continue;
    const index = Number.isInteger(ch.index) && ch.index >= 0 ? ch.index : i;
    const rawDelta = ch.delta && typeof ch.delta === 'object' ? ch.delta : {};
    const cleanDelta = {};

    if (rawDelta.role) {
      cleanDelta.role = 'assistant';
    }
    if (typeof rawDelta.content === 'string') {
      cleanDelta.content = rawDelta.content;
    } else if (typeof rawDelta.content === 'number' && Number.isFinite(rawDelta.content)) {
      // Some upstreams (Workers AI) occasionally emit `"content": 1` instead of
      // a string; coercing keeps the chunk schema-valid for OpenAI-compatible
      // clients that would otherwise throw "Invalid stream event".
      cleanDelta.content = String(rawDelta.content);
    } else if (Array.isArray(rawDelta.content)) {
      const joined = rawDelta.content.map(p => (typeof p === 'string' ? p : p?.text || '')).join('');
      if (joined) cleanDelta.content = joined;
    }
    if (typeof rawDelta.reasoning_content === 'string' && rawDelta.reasoning_content.length > 0) {
      cleanDelta.reasoning_content = rawDelta.reasoning_content;
    }
    if (typeof rawDelta.reasoning === 'string' && rawDelta.reasoning.length > 0) {
      cleanDelta.reasoning = rawDelta.reasoning;
    }
    if (Array.isArray(rawDelta.tool_calls) && rawDelta.tool_calls.length > 0) {
      const normalizedCalls = rawDelta.tool_calls
        .map((tc, idx) => normalizeSSEToolCall(tc, idx))
        .filter(Boolean);
      if (normalizedCalls.length > 0) {
        cleanDelta.tool_calls = normalizedCalls;
      }
    } else if (rawDelta.function_call && typeof rawDelta.function_call === 'object') {
      const converted = normalizeSSEToolCall({ index: 0, type: 'function', function: rawDelta.function_call }, 0);
      if (converted) cleanDelta.tool_calls = [converted];
    }

    const finishReason = normalizeSSEFinishReason(ch.finish_reason);
    if (finishReason !== null) {
      state.finished = true;
    }

    // Skip empty no-op delta chunks with no finish_reason unless role is being introduced.
    if (Object.keys(cleanDelta).length === 0 && finishReason === null) {
      continue;
    }

    cleanChoices.push({
      index,
      delta: cleanDelta,
      finish_reason: finishReason
    });
  }

  if (cleanChoices.length === 0) {
    return usage
      ? { id: baseId, object: 'chat.completion.chunk', created, model, choices: [], usage }
      : null;
  }

  return {
    id: baseId,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: cleanChoices,
    ...(usage ? { usage } : {})
  };
}

function jsonCompletionToSSEStream(parsedJson, model) {
  const encoder = new TextEncoder();
  const normalized = normalizeToolCallsInResponse(parsedJson);
  const ch = normalized?.choices?.[0];
  const msg = ch?.message || {};
  const delta = { role: 'assistant' };
  if (typeof msg.content === 'string' && msg.content.length > 0) delta.content = msg.content;
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.length > 0) delta.reasoning_content = msg.reasoning_content;
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    delta.tool_calls = msg.tool_calls.map((tc, idx) => normalizeSSEToolCall(tc, idx)).filter(Boolean);
  }
  const chunk = {
    id: normalized?.id || `chatcmpl-gw-${Date.now().toString(36)}`,
    object: 'chat.completion.chunk',
    created: Number.isFinite(normalized?.created) ? Math.trunc(normalized.created) : Math.floor(Date.now() / 1000),
    model: normalized?.model || model || 'auto',
    choices: [{
      index: 0,
      delta,
      finish_reason: normalizeSSEFinishReason(ch?.finish_reason) || (delta.tool_calls ? 'tool_calls' : 'stop')
    }],
    ...(normalizeSSEUsage(normalized?.usage) ? { usage: normalizeSSEUsage(normalized.usage) } : {})
  };
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    }
  });
}

async function verifyAndNormalizeSSEStream(upstreamReadable, model, providerName = 'upstream') {
  if (!upstreamReadable) {
    return { ok: false, status: 502, error: `Empty stream body from ${providerName}` };
  }
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const state = {
    id: `chatcmpl-gw-${Date.now().toString(36)}`,
    created: Math.floor(Date.now() / 1000),
    model: model || 'auto',
    finished: false,
    toolIndex: 0
  };
  let buffer = '';
  let doneEmitted = false;
  let hasValidChunk = false;
  let preflightError = null;
  const initialEvents = [];

  const handleParsedLine = (rawLine, emitFn) => {
    const line = rawLine.trim();
    if (!line || line.startsWith(':') || !line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      if (!doneEmitted) {
        doneEmitted = true;
        emitFn('data: [DONE]\n\n');
      }
      return;
    }
    let obj;
    try { obj = JSON.parse(payload); } catch { return; }
    if (!hasValidChunk && obj?.error) {
      preflightError = typeof obj.error === 'string'
        ? obj.error
        : (obj.error?.message || JSON.stringify(obj.error));
      return;
    }
    const normalized = normalizeOpenAISSEChunk(obj, state);
    if (normalized) {
      hasValidChunk = true;
      emitFn(`data: ${JSON.stringify(normalized)}\n\n`);
    }
  };

  const reader = upstreamReadable.getReader();
  try {
    while (!hasValidChunk && !preflightError) {
      const { done, value } = await reader.read();
      if (done) {
        if (buffer.trim()) {
          handleParsedLine(buffer, ev => initialEvents.push(ev));
          buffer = '';
        }
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const rawLine of lines) {
        handleParsedLine(rawLine, ev => initialEvents.push(ev));
        if (preflightError) break;
      }
    }
  } catch (err) {
    try { await reader.cancel(); } catch {}
    throw err;
  }

  if (preflightError) {
    try { await reader.cancel(); } catch {}
    return { ok: false, status: 502, error: `${providerName} stream error: ${String(preflightError).slice(0, 200)}` };
  }

  if (!hasValidChunk) {
    try { await reader.cancel(); } catch {}
    return { ok: false, status: 502, error: `${providerName} returned empty or non-SSE stream` };
  }

  const body = new ReadableStream({
    async start(controller) {
      try {
        for (const ev of initialEvents) {
          controller.enqueue(encoder.encode(ev));
        }
        if (doneEmitted) {
          try { await reader.cancel(); } catch {}
          controller.close();
          return;
        }
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const rawLine of lines) {
            handleParsedLine(rawLine, ev => controller.enqueue(encoder.encode(ev)));
          }
        }
        if (buffer.trim()) {
          handleParsedLine(buffer, ev => controller.enqueue(encoder.encode(ev)));
        }
        if (!doneEmitted) {
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      try { return reader.cancel(); } catch {}
    }
  });

  return { ok: true, stream: true, body };
}

// PHASE 7: Puter.js driver-call provider
// Puter.js "User-Pays" AI: one auth token gives access to 957 models across
// OpenAI, Anthropic, Google, xAI, Alibaba, DeepSeek, Moonshot, Mistral, Z.AI,
// OpenRouter, Infron, Together AI, BytePlus, Azure and MiniMax.
const PUTER_IFACE = 'puter-chat-completion';
const PUTER_DRIVER = 'ai-chat';

function puterArgsFromPayload(payload, model) {
  const args = {
    messages: payload.messages || [],
    model
  };
  if (payload.max_tokens !== undefined) args.max_tokens = payload.max_tokens;
  if (payload.temperature !== undefined) args.temperature = payload.temperature;
  if (payload.top_p !== undefined) args.top_p = payload.top_p;
  if (Array.isArray(payload.stop)) args.stopSequences = payload.stop;
  if (payload.stream) args.stream = true;
  if (Array.isArray(payload.tools) && payload.tools.length) {
    args.tools = payload.tools.map(t => {
      if (t.type !== 'function' || !t.function) return t;
      const { strict, ...fnRest } = t.function;
      return { type: 'function', function: { ...fnRest, parameters: sanitizeToolSchema(fnRest.parameters) } };
    });
  }
  if (payload.tool_choice !== undefined) args.toolChoice = payload.tool_choice;
  if (payload.response_format?.type === 'json_object') {
    args.outputFormat = { type: 'json_schema', schema: payload.response_format?.json_schema?.schema || { type: 'object' } };
  }
  return args;
}

// Puter models released on/after 2026-09-01 already return OpenAI-shaped responses,
// but older ones (claude-opus-5 etc.) may return Anthropic-native shapes. normalize:true
// forces a single OpenAI-shaped response for every model.
function puterToOpenAIResponse(result, model) {
  const msg = result?.message || {};
  let content = msg.content;
  if (Array.isArray(content)) {
    content = content.map(b => (typeof b === 'string' ? b : (b?.text || ''))).join('');
  }
  const toolCalls = Array.isArray(msg.tool_calls)
    ? msg.tool_calls.map((tc, idx) => ({
        id: tc.id || `call_${idx}`,
        type: 'function',
        function: {
          name: tc.function?.name || tc.name || 'tool',
          arguments: typeof (tc.function?.arguments ?? tc.arguments) === 'string'
            ? (tc.function?.arguments ?? tc.arguments)
            : JSON.stringify(tc.function?.arguments ?? tc.arguments ?? {})
        }
      }))
    : undefined;

  const usage = result?.usage || {};
  return {
    id: result?.id || `chatcmpl-puter-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: result?.model || model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: content ?? null,
        ...(toolCalls?.length ? { tool_calls: toolCalls } : {})
      },
      finish_reason: result?.finish_reason || (toolCalls?.length ? 'tool_calls' : 'stop')
    }],
    usage: {
      prompt_tokens: usage.prompt_tokens ?? usage.input_tokens ?? 0,
      completion_tokens: usage.completion_tokens ?? usage.output_tokens ?? 0,
      total_tokens: usage.total_tokens ?? (usage.prompt_tokens ?? usage.input_tokens ?? 0) + (usage.completion_tokens ?? usage.output_tokens ?? 0)
    }
  };
}

// Puter streaming protocol: the ReadableStream adapter emits plain text chunks as raw
// UTF-8 text; every other chunk type (text is included when the adapter is bypassed) is
// JSON with a `type` field. See ChatResponseChunk in the Puter docs for the full shape.
function puterChunkToOpenAIChunk(chunk, state) {
  if (!chunk || typeof chunk !== 'object') return null;
  const base = {
    id: state.id,
    object: 'chat.completion.chunk',
    created: state.created,
    model: state.model
  };

  const EMPTY_CHOICE = { index: 0, delta: {}, finish_reason: null };

  switch (chunk.type) {
    case 'text': {
      if (state.finished) return null;
      if (typeof chunk.text !== 'string' || chunk.text.length === 0) return null;
      return { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: chunk.text }, finish_reason: null }] };
    }

    case 'reasoning': {
      if (state.finished) return null;
      if (typeof chunk.reasoning !== 'string' || chunk.reasoning.length === 0) return null;
      return { ...base, choices: [{ index: 0, delta: { role: 'assistant', reasoning: chunk.reasoning }, finish_reason: null }] };
    }

    case 'tool_use': {
      const idx = Number.isInteger(chunk.index) && chunk.index >= 0 ? chunk.index : state.toolIndex++;
      return {
        ...base,
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{
              index: idx,
              id: chunk.id || `call_${idx}`,
              type: 'function',
              function: {
                name: chunk.name || 'tool',
                arguments: typeof chunk.input === 'string' ? chunk.input : JSON.stringify(chunk.input || {})
              }
            }]
          },
          finish_reason: null
        }]
      };
    }

    case 'tool_use_start': {
      const idx = Number.isInteger(chunk.index) && chunk.index >= 0 ? chunk.index : state.toolIndex++;
      return {
        ...base,
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{ index: idx, id: chunk.id || `call_${idx}`, type: 'function', function: { name: chunk.name || 'tool', arguments: '' } }]
          },
          finish_reason: null
        }]
      };
    }

    case 'tool_input_delta': {
      const idx = Number.isInteger(chunk.index) && chunk.index >= 0 ? chunk.index : state.toolIndex;
      return {
        ...base,
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: idx, function: { arguments: String(chunk.partialJson || '') } }] },
          finish_reason: null
        }]
      };
    }

    case 'usage': {
      if (state.finished) return null;
      state.finished = true;
      const u = chunk.usage || {};
      const prompt = u.prompt_tokens ?? u.input_tokens ?? 0;
      const completion = u.completion_tokens ?? u.output_tokens ?? 0;
      let finish = chunk.finish_reason || null;
      if (!finish && typeof chunk.stopReason === 'string') {
        finish = normalizeSSEFinishReason(chunk.stopReason);
      }
      return {
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: finish || 'stop' }],
        usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: u.total_tokens ?? (prompt + completion) }
      };
    }

    case 'error': {
      if (state.finished) return null;
      state.finished = true;
      const msg = String(chunk.message || chunk.code || 'Puter stream error').slice(0, 220);
      return {
        ...base,
        choices: [{ index: 0, delta: { role: 'assistant', content: `\n\n[Puter Stream Error: ${msg}]` }, finish_reason: 'stop' }]
      };
    }

    case 'refusal_fallback':
    case 'compaction':
    case 'extra_content':
    case 'reasoning_start':
    case 'reasoning_detail':
    case 'image':
    case 'server_tool':
    case 'safeguard_results':
      return null;

    default:
      return null;
  }
}

function puterStreamToOpenAISSE(upstreamReadable, model) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const id = `chatcmpl-puter-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const state = { id, created, model: model || 'auto', finished: false, toolIndex: 0 };

  // Puter's plain-text lines bypass JSON encoding entirely, so wrap them as text chunks.
  const emit = (controller, obj) => {
    const normalized = puterChunkToOpenAIChunk(obj, state);
    if (normalized) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(normalized)}\n\n`));
    }
  };

  return new ReadableStream({
    async start(controller) {
      const reader = upstreamReadable.getReader();
      let buffer = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line || line === 'data: [DONE]' || line === '[DONE]') continue;
            if (line.startsWith('data: ')) {
              emit(controller, safeJsonParse(line.slice(6).trim()));
              continue;
            }
            let parsed = null;
            try { parsed = JSON.parse(line); } catch { parsed = null; }
            if (parsed && typeof parsed === 'object') {
              emit(controller, parsed);
            } else {
              // Raw UTF-8 text chunk from Puter's ReadableStream adapter.
              emit(controller, { type: 'text', text: line });
            }
          }
        }
        const tail = buffer.trim();
        if (tail) {
          let parsed = null;
          try { parsed = JSON.parse(tail); } catch { parsed = null; }
          emit(controller, parsed && typeof parsed === 'object' ? parsed : { type: 'text', text: tail });
        }
        if (!state.finished) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            id, object: 'chat.completion.chunk', created, model: state.model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
          })}\n\n`));
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      try { return reader.cancel(); } catch {}
    }
  });
}

function safeJsonParse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

export async function callPuterChat({ model, key, payload, signal }) {
  const args = puterArgsFromPayload(payload, model);
  const body = {
    auth_token: key,
    interface: PUTER_IFACE,
    driver: PUTER_DRIVER,
    test_mode: false,
    method: 'complete',
    args: { ...args, normalize: true }
  };

  const res = await fetch('https://api.puter.com/drivers/call', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });

  // Streaming first: never touch res.text()/res.json() before handing res.body to the
  // SSE adapter, because reading the body consumes it.
  if (payload.stream) {
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const looksJson = ct.includes('application/json');
    if (res.ok && res.body && !looksJson) {
      return {
        ok: true,
        status: 200,
        stream: true,
        headers: res.headers,
        body: puterStreamToOpenAISSE(res.body, model)
      };
    }
    if (res.ok && res.body) {
      // Stream requested but the driver answered with one JSON payload — adapt it to SSE.
      const rawText = await res.text();
      let json;
      try { json = JSON.parse(rawText); } catch {
        return { ok: false, status: 502, error: `Puter: Non-JSON response: ${rawText.slice(0, 120)}`, headers: res.headers };
      }
      if (json.error || json.success === false) {
        return { ok: false, status: 502, error: `Puter: ${json.message || json.error?.message || JSON.stringify(json).slice(0, 160)}`, headers: res.headers };
      }
      const single = json.result !== undefined ? json.result : json;
      return {
        ok: true,
        status: 200,
        stream: true,
        headers: res.headers,
        body: jsonCompletionToSSEStream(puterToOpenAIResponse(single, model), model)
      };
    }
    // error response for a stream request — fall through to the text error path below
  }

  const rawText = await res.text();
  if (!res.ok) {
    let errMsg = rawText.slice(0, 200);
    try {
      const err = JSON.parse(rawText);
      errMsg = err.message || err.error || errMsg;
    } catch {}
    return { ok: false, status: res.status, error: `Puter: ${errMsg}`, headers: res.headers };
  }

  let json;
  try {
    json = JSON.parse(rawText);
  } catch {
    return { ok: false, status: 502, error: `Puter: Non-JSON response: ${rawText.slice(0, 120)}`, headers: res.headers };
  }

  if (json.error || json.success === false) {
    const code = json.code || json?.error?.code || 'error';
    return { ok: false, status: res.status === 200 ? 502 : res.status, error: `Puter: ${json.message || json.error?.message || JSON.stringify(json).slice(0, 160)} (${code})`, headers: res.headers };
  }

  const result = json.result !== undefined ? json.result : json;

  return {
    ok: true,
    status: 200,
    stream: false,
    headers: res.headers,
    json: puterToOpenAIResponse(result, model)
  };
}

export async function callChatProvider({ env, provider, model, key, payload, signal }) {
  const meta = PROVIDER_META[provider];
  if (!meta) throw new Error(`Unknown provider: ${provider}`);

  if (meta.protocol === 'puter') {
    return await callPuterChat({ model, key, payload, signal });
  }

  if (meta.protocol === 'workers-ai') {
    if (!env?.AI) return { ok: false, status: 503, error: 'Workers AI binding not configured' };
    const cleanMessages = (payload.messages || []).map(m => ({
      role: m.role === 'developer' ? 'system' : m.role,
      content: typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content) ? m.content.map(p => p.text || '').join('\n') : String(m.content ?? '')
    }));
    const aiInput = {
      messages: cleanMessages,
      stream: Boolean(payload.stream)
    };
    if (payload.max_tokens !== undefined) aiInput.max_tokens = payload.max_tokens;
    if (!payload._stripOptional) {
      if (payload.temperature !== undefined) aiInput.temperature = payload.temperature;
    }
    if (Array.isArray(payload.tools) && payload.tools.length) {
      aiInput.tools = payload.tools.map(t => (t.type === 'function' && t.function)
        ? { type: 'function', function: { name: t.function.name, description: t.function.description || '', parameters: sanitizeToolSchema(t.function.parameters) } }
        : t);
    }

    try {
      const out = await env.AI.run(model, aiInput);
      if (payload.stream && out instanceof ReadableStream) {
        const verified = await verifyAndNormalizeSSEStream(out, model, provider);
        if (!verified.ok) return verified;
        return {
          ok: true,
          status: 200,
          stream: true,
          body: verified.body
        };
      }
      if (out?.choices) {
        return { ok: true, status: 200, stream: false, json: normalizeToolCallsInResponse(out) };
      }
      const toolCalls = Array.isArray(out?.tool_calls)
        ? out.tool_calls.map(tc => ({
            id: `call_${Math.random().toString(36).slice(2, 10)}`,
            type: 'function',
            function: {
              name: tc.name,
              arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments || {})
            }
          }))
        : undefined;
      return {
        ok: true,
        status: 200,
        stream: false,
        json: {
          id: `chatcmpl-cfai-${Date.now()}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: out?.response ?? null,
              ...(toolCalls?.length ? { tool_calls: toolCalls } : {})
            },
            finish_reason: toolCalls?.length ? 'tool_calls' : 'stop'
          }],
          usage: out?.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
        }
      };
    } catch (err) {
      return { ok: false, status: 502, error: err?.message || 'Workers AI execution error' };
    }
  }

  if (meta.protocol === 'gemini') {
    const action = payload.stream ? 'streamGenerateContent?alt=sse&' : 'generateContent?';
    const url = `${meta.baseUrl}/models/${encodeURIComponent(model)}:${action}key=${encodeURIComponent(key)}`;
    const gemBody = openAIToGeminiRequest(payload);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(gemBody),
      signal
    });

    if (!res.ok) {
      const text = await res.text();
      return { ok: false, status: res.status, error: text, headers: res.headers };
    }

    if (payload.stream) {
      const verified = await verifyAndNormalizeSSEStream(geminiSSEToOpenAISSE(res.body, model), model, provider);
      if (!verified.ok) return { ...verified, headers: res.headers };
      return {
        ok: true,
        status: 200,
        stream: true,
        headers: res.headers,
        body: verified.body
      };
    }

    const gemJson = await res.json();
    return {
      ok: true,
      status: 200,
      stream: false,
      headers: res.headers,
      json: geminiToOpenAIResponse(gemJson, model)
    };
  }

  // OpenAI-compatible protocol
  const headers = {
    'Content-Type': 'application/json',
    ...(meta.extraHeaders || {})
  };
  if (!meta.keyless) {
    headers.Authorization = `Bearer ${key}`;
  }

  const body = sanitizeOpenAIPayload(payload, model, meta);
  const res = await fetch(`${meta.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal
  });

  if (!res.ok) {
    const text = await res.text();
    return { ok: false, status: res.status, error: text, headers: res.headers };
  }

  if (payload.stream) {
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      const rawText = await res.text();
      let parsed;
      try { parsed = JSON.parse(rawText); } catch {
        return { ok: false, status: 502, error: `Non-JSON stream response from ${provider}: ${rawText.slice(0, 120)}`, headers: res.headers };
      }
      if (parsed?.error || !Array.isArray(parsed?.choices)) {
        const errMsg = parsed?.error?.message || (typeof parsed?.error === 'string' ? parsed.error : rawText.slice(0, 160));
        return { ok: false, status: 502, error: `${provider} JSON error on stream: ${errMsg}`, headers: res.headers };
      }
      return {
        ok: true,
        status: 200,
        stream: true,
        headers: res.headers,
        body: jsonCompletionToSSEStream(parsed, model)
      };
    }
    const verified = await verifyAndNormalizeSSEStream(res.body, model, provider);
    if (!verified.ok) return { ...verified, headers: res.headers };
    return {
      ok: true,
      status: 200,
      stream: true,
      headers: res.headers,
      body: verified.body
    };
  }

  const rawText = await res.text();
  let parsedJson;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      status: 502,
      error: `Non-JSON response from ${provider}: ${rawText.slice(0, 120)}`,
      headers: res.headers
    };
  }
  const json = normalizeToolCallsInResponse(parsedJson);
  return {
    ok: true,
    status: 200,
    stream: false,
    headers: res.headers,
    json
  };
}

export async function callImageProvider({ env, provider, model, key, prompt, size = '1024x1024', signal }) {
  const meta = PROVIDER_META[provider];
  if (!meta) throw new Error(`Unknown image provider: ${provider}`);

  if (meta.protocol === 'workers-ai-image') {
    if (!env?.AI) return { ok: false, status: 503, error: 'Workers AI binding not configured' };
    try {
      let runInput = { prompt };
      if (model.includes('flux-2')) {
        const form = new FormData();
        form.append('prompt', prompt);
        const formReq = new Request('http://internal', { method: 'POST', body: form });
        runInput = {
          multipart: {
            body: formReq.body,
            contentType: formReq.headers.get('content-type')
          }
        };
      }
      const out = await env.AI.run(model, runInput);
      let b64 = null;
      if (out?.image) {
        b64 = out.image;
      } else if (out instanceof ReadableStream) {
        const ab = await new Response(out).arrayBuffer();
        b64 = bytesToBase64(new Uint8Array(ab));
      } else if (out instanceof Uint8Array || out instanceof ArrayBuffer) {
        b64 = bytesToBase64(out instanceof ArrayBuffer ? new Uint8Array(out) : out);
      }
      if (!b64) {
        return { ok: false, status: 502, error: 'Workers AI returned empty image output' };
      }
      return {
        ok: true,
        status: 200,
        json: {
          created: Math.floor(Date.now() / 1000),
          model,
          provider,
          data: [{
            b64_json: b64,
            mime_type: 'image/png',
            revised_prompt: prompt
          }]
        }
      };
    } catch (err) {
      return { ok: false, status: 502, error: err?.message || 'Workers AI image generation error' };
    }
  }

  if (meta.protocol === 'gemini-image') {
    const url = `${meta.baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ['IMAGE', 'TEXT'] }
      }),
      signal
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: await res.text(), headers: res.headers };
    }
    const gem = await res.json();
    const parts = gem?.candidates?.[0]?.content?.parts || [];
    const imgPart = parts.find(p => p.inlineData?.data);
    if (!imgPart) {
      return { ok: false, status: 502, error: 'Gemini returned no image data' };
    }
    return {
      ok: true,
      status: 200,
      json: {
        created: Math.floor(Date.now() / 1000),
        model,
        provider,
        data: [{
          b64_json: imgPart.inlineData.data,
          mime_type: imgPart.inlineData.mimeType || 'image/png',
          revised_prompt: prompt
        }]
      }
    };
  }

  if (meta.protocol === 'pollinations-image') {
    const [wRaw, hRaw] = String(size).split('x');
    const width = Number(wRaw) || 1024;
    const height = Number(hRaw) || 1024;
    const seed = Math.floor(Math.random() * 1_000_000);
    const imageUrl = `${meta.baseUrl}/prompt/${encodeURIComponent(prompt)}?width=${width}&height=${height}&model=${encodeURIComponent(model)}&seed=${seed}&nologo=true`;
    const res = await fetch(imageUrl, { signal });
    if (!res.ok) {
      return { ok: false, status: res.status, error: await res.text(), headers: res.headers };
    }
    const buf = await res.arrayBuffer();
    const b64 = bytesToBase64(new Uint8Array(buf));
    return {
      ok: true,
      status: 200,
      json: {
        created: Math.floor(Date.now() / 1000),
        model,
        provider,
        data: [{
          url: imageUrl,
          b64_json: b64,
          mime_type: res.headers.get('content-type') || 'image/jpeg',
          revised_prompt: prompt
        }]
      }
    };
  }

  return { ok: false, status: 400, error: `Unsupported image protocol: ${meta.protocol}` };
}

export async function callVideoProvider({ provider, model, key, prompt, signal }) {
  const meta = PROVIDER_META[provider];
  if (!meta) throw new Error(`Unknown video provider: ${provider}`);

  if (meta.protocol === 'gemini-video') {
    const url = `${meta.baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: `Generate a short video clip: ${prompt}` }] }]
      }),
      signal
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: await res.text(), headers: res.headers };
    }
    const json = await res.json();
    const parts = json?.candidates?.[0]?.content?.parts || [];
    const mediaPart = parts.find(p => p.inlineData?.data || p.fileData?.fileUri);
    if (!mediaPart) {
      return {
        ok: false,
        status: 501,
        error: `Model ${model} returned text instead of video output on this tier.`
      };
    }
    return {
      ok: true,
      status: 200,
      json: {
        created: Math.floor(Date.now() / 1000),
        model,
        provider,
        data: [{
          b64_json: mediaPart.inlineData?.data,
          url: mediaPart.fileData?.fileUri,
          mime_type: mediaPart.inlineData?.mimeType || 'video/mp4'
        }]
      }
    };
  }

  return { ok: false, status: 400, error: `Unsupported video protocol: ${meta.protocol}` };
}

export async function callEmbeddingsProvider({ env, provider, model, key, input, signal }) {
  const meta = PROVIDER_META[provider];
  if (!meta) throw new Error(`Unknown embedding provider: ${provider}`);
  const texts = Array.isArray(input) ? input.map(String) : [String(input ?? '')];

  if (meta.protocol === 'workers-ai-embed') {
    if (!env?.AI) return { ok: false, status: 503, error: 'Workers AI binding not configured' };
    try {
      const out = await env.AI.run(model, { text: texts });
      const vectors = out?.data || (Array.isArray(out?.embedding) ? [out.embedding] : null);
      if (!Array.isArray(vectors) || !vectors.length) {
        return { ok: false, status: 502, error: 'Workers AI returned empty embeddings' };
      }
      return {
        ok: true,
        status: 200,
        json: {
          object: 'list',
          model,
          data: vectors.map((emb, index) => ({ object: 'embedding', index, embedding: emb })),
          usage: { prompt_tokens: 0, total_tokens: 0 }
        }
      };
    } catch (err) {
      return { ok: false, status: 502, error: err?.message || 'Workers AI embedding error' };
    }
  }

  if (meta.protocol === 'gemini-embed') {
    const vectors = [];
    for (const txt of texts) {
      const url = `${meta.baseUrl}/models/${encodeURIComponent(model)}:embedContent?key=${encodeURIComponent(key)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: { parts: [{ text: txt }] } }),
        signal
      });
      if (!res.ok) {
        return { ok: false, status: res.status, error: await res.text(), headers: res.headers };
      }
      const g = await res.json();
      if (!Array.isArray(g?.embedding?.values)) {
        return { ok: false, status: 502, error: 'Gemini returned invalid embedding' };
      }
      vectors.push(g.embedding.values);
    }
    return {
      ok: true,
      status: 200,
      json: {
        object: 'list',
        model,
        data: vectors.map((emb, index) => ({ object: 'embedding', index, embedding: emb })),
        usage: { prompt_tokens: 0, total_tokens: 0 }
      }
    };
  }

  return { ok: false, status: 400, error: `Unsupported embedding protocol: ${meta.protocol}` };
}

export async function callAudioTranscription({ env, provider, model, key, formData, audioBytes, signal }) {
  const meta = PROVIDER_META[provider];
  if (!meta) throw new Error(`Unknown audio provider: ${provider}`);

  if (meta.protocol === 'groq-audio') {
    const fd = new FormData();
    const file = formData.get('file');
    if (file) fd.append('file', file);
    fd.append('model', model);
    if (formData.get('language')) fd.append('language', String(formData.get('language')));
    if (formData.get('prompt')) fd.append('prompt', String(formData.get('prompt')));
    const res = await fetch(`${meta.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: fd,
      signal
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: await res.text(), headers: res.headers };
    }
    return { ok: true, status: 200, json: await res.json() };
  }

  if (meta.protocol === 'workers-ai-audio') {
    if (!env?.AI) return { ok: false, status: 503, error: 'Workers AI binding not configured' };
    try {
      const out = await env.AI.run(model, { audio: [...audioBytes] });
      return {
        ok: true,
        status: 200,
        json: { text: out?.text || '' }
      };
    } catch (err) {
      return { ok: false, status: 502, error: err?.message || 'Workers AI audio error' };
    }
  }

  return { ok: false, status: 400, error: `Unsupported audio protocol: ${meta.protocol}` };
}

export async function callTTSProvider({ env, provider, model, key, input, voice = 'autumn', signal }) {
  const meta = PROVIDER_META[provider];
  if (!meta) throw new Error(`Unknown TTS provider: ${provider}`);

  if (meta.protocol === 'workers-ai-tts') {
    if (!env?.AI) return { ok: false, status: 503, error: 'Workers AI binding not configured' };
    try {
      const out = await env.AI.run(model, { text: String(input || '') });
      if (out instanceof ReadableStream) {
        return { ok: true, status: 200, body: out, contentType: 'audio/mpeg' };
      }
      if (out instanceof Uint8Array || out instanceof ArrayBuffer) {
        return { ok: true, status: 200, body: out, contentType: 'audio/mpeg' };
      }
      if (out?.audio) {
        const bin = Uint8Array.from(atob(out.audio), c => c.charCodeAt(0));
        return { ok: true, status: 200, body: bin, contentType: 'audio/mpeg' };
      }
      return { ok: false, status: 502, error: 'Workers AI returned empty audio' };
    } catch (err) {
      return { ok: false, status: 502, error: err?.message || 'Workers AI TTS error' };
    }
  }

  if (meta.protocol === 'groq-tts') {
    const res = await fetch(`${meta.baseUrl}/audio/speech`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model,
        input: String(input || ''),
        voice,
        response_format: 'wav'
      }),
      signal
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: await res.text(), headers: res.headers };
    }
    return {
      ok: true,
      status: 200,
      body: res.body,
      contentType: res.headers.get('content-type') || 'audio/wav'
    };
  }

  return { ok: false, status: 400, error: `Unsupported TTS protocol: ${meta.protocol}` };
}
