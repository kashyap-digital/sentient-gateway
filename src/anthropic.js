/**
 * Bidirectional Anthropic Messages API (/v1/messages) <-> OpenAI Chat Completions translator.
 * Allows standard Claude Code and Anthropic SDKs to target this gateway seamlessly.
 */

export function anthropicToOpenAI(body, resolvedModel) {
  const messages = [];

  if (body.system) {
    const sysText = Array.isArray(body.system)
      ? body.system.map(b => (typeof b === 'string' ? b : b.text || '')).filter(Boolean).join('\n\n')
      : String(body.system);
    if (sysText) {
      messages.push({ role: 'system', content: sysText });
    }
  }

  for (const msg of body.messages || []) {
    if (typeof msg.content === 'string') {
      messages.push({ role: msg.role, content: msg.content });
      continue;
    }

    if (!Array.isArray(msg.content)) {
      messages.push({ role: msg.role, content: String(msg.content ?? '') });
      continue;
    }

    if (msg.role === 'assistant') {
      const textParts = [];
      const toolCalls = [];
      for (const block of msg.content) {
        if (block.type === 'text' && block.text) {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id || `call_${Math.random().toString(36).slice(2, 10)}`,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input || {})
            }
          });
        }
      }
      const out = {
        role: 'assistant',
        content: textParts.length ? textParts.join('\n') : null
      };
      if (toolCalls.length) out.tool_calls = toolCalls;
      messages.push(out);
    } else {
      // User message may contain text, images, and tool_result blocks
      const userParts = [];
      const toolResults = [];
      for (const block of msg.content) {
        if (block.type === 'text') {
          userParts.push({ type: 'text', text: block.text || '' });
        } else if (block.type === 'image' && block.source) {
          const url = block.source.type === 'base64'
            ? `data:${block.source.media_type || 'image/png'};base64,${block.source.data}`
            : block.source.url;
          if (url) userParts.push({ type: 'image_url', image_url: { url } });
        } else if (block.type === 'tool_result') {
          const contentStr = Array.isArray(block.content)
            ? block.content.map(c => (typeof c === 'string' ? c : c.text || JSON.stringify(c))).join('\n')
            : (typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''));
          toolResults.push({
            role: 'tool',
            tool_call_id: block.tool_use_id,
            content: contentStr
          });
        }
      }
      for (const tr of toolResults) messages.push(tr);
      if (userParts.length === 1 && userParts[0].type === 'text') {
        messages.push({ role: 'user', content: userParts[0].text });
      } else if (userParts.length > 0) {
        messages.push({ role: 'user', content: userParts });
      }
    }
  }

  const openaiReq = {
    model: resolvedModel || body.model || 'coding',
    messages,
    max_tokens: body.max_tokens || 4096,
    stream: Boolean(body.stream)
  };

  if (body.temperature !== undefined) openaiReq.temperature = body.temperature;
  if (body.top_p !== undefined) openaiReq.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) {
    openaiReq.stop = body.stop_sequences;
  }

  if (Array.isArray(body.tools) && body.tools.length) {
    openaiReq.tools = body.tools.map(t => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.input_schema || { type: 'object', properties: {} }
      }
    }));
  }

  if (body.tool_choice) {
    if (body.tool_choice.type === 'auto') openaiReq.tool_choice = 'auto';
    else if (body.tool_choice.type === 'any') openaiReq.tool_choice = 'required';
    else if (body.tool_choice.type === 'tool' && body.tool_choice.name) {
      openaiReq.tool_choice = { type: 'function', function: { name: body.tool_choice.name } };
    }
  }

  return openaiReq;
}

function mapFinishReason(reason) {
  if (reason === 'tool_calls') return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  return 'end_turn';
}

export function openAIToAnthropicResponse(oai, requestedModel) {
  const choice = oai?.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];

  if (msg.content) {
    content.push({ type: 'text', text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      let parsedInput = {};
      try {
        parsedInput = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        parsedInput = { raw: tc.function?.arguments || '' };
      }
      content.push({
        type: 'tool_use',
        id: tc.id || `toolu_${Math.random().toString(36).slice(2, 10)}`,
        name: tc.function?.name || 'unknown',
        input: parsedInput
      });
    }
  }
  if (!content.length) {
    content.push({ type: 'text', text: '' });
  }

  return {
    id: oai.id ? `msg_${String(oai.id).replace(/[^a-zA-Z0-9_-]/g, '')}` : `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: requestedModel || oai.model || 'coding',
    content,
    stop_reason: mapFinishReason(choice.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: oai.usage?.prompt_tokens || 0,
      output_tokens: oai.usage?.completion_tokens || 0
    }
  };
}

export function openAIStreamToAnthropicStream(openaiReadable, requestedModel) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const msgId = `msg_${Date.now()}`;

  let buffer = '';
  let started = false;
  let textBlockIndex = -1;
  let nextBlockIndex = 0;
  const toolBlocks = new Map(); // oai tool index -> anthropic block index
  let finishReason = 'end_turn';
  let outputTokens = 0;

  function sse(event, data) {
    return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  return new ReadableStream({
    async start(controller) {
      const reader = openaiReadable.getReader();

      function ensureStarted() {
        if (!started) {
          started = true;
          controller.enqueue(sse('message_start', {
            type: 'message_start',
            message: {
              id: msgId,
              type: 'message',
              role: 'assistant',
              model: requestedModel || 'coding',
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 }
            }
          }));
        }
      }

      function closeOpenBlocks() {
        if (textBlockIndex >= 0) {
          controller.enqueue(sse('content_block_stop', { type: 'content_block_stop', index: textBlockIndex }));
          textBlockIndex = -1;
        }
        for (const [, blockIdx] of toolBlocks.entries()) {
          controller.enqueue(sse('content_block_stop', { type: 'content_block_stop', index: blockIdx }));
        }
        toolBlocks.clear();
      }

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
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') {
              ensureStarted();
              closeOpenBlocks();
              controller.enqueue(sse('message_delta', {
                type: 'message_delta',
                delta: { stop_reason: finishReason, stop_sequence: null },
                usage: { output_tokens: outputTokens }
              }));
              controller.enqueue(sse('message_stop', { type: 'message_stop' }));
              controller.close();
              return;
            }

            let chunk;
            try { chunk = JSON.parse(payload); } catch { continue; }
            ensureStarted();

            if (chunk.usage?.completion_tokens) outputTokens = chunk.usage.completion_tokens;
            const choice = chunk.choices?.[0];
            if (!choice) continue;
            if (choice.finish_reason) finishReason = mapFinishReason(choice.finish_reason);

            const delta = choice.delta || {};
            if (delta.content) {
              if (textBlockIndex < 0) {
                textBlockIndex = nextBlockIndex++;
                controller.enqueue(sse('content_block_start', {
                  type: 'content_block_start',
                  index: textBlockIndex,
                  content_block: { type: 'text', text: '' }
                }));
              }
              controller.enqueue(sse('content_block_delta', {
                type: 'content_block_delta',
                index: textBlockIndex,
                delta: { type: 'text_delta', text: delta.content }
              }));
            }

            if (Array.isArray(delta.tool_calls)) {
              if (textBlockIndex >= 0) {
                controller.enqueue(sse('content_block_stop', { type: 'content_block_stop', index: textBlockIndex }));
                textBlockIndex = -1;
              }
              for (const tc of delta.tool_calls) {
                const tcIdx = tc.index ?? 0;
                if (!toolBlocks.has(tcIdx)) {
                  const blockIdx = nextBlockIndex++;
                  toolBlocks.set(tcIdx, blockIdx);
                  controller.enqueue(sse('content_block_start', {
                    type: 'content_block_start',
                    index: blockIdx,
                    content_block: {
                      type: 'tool_use',
                      id: tc.id || `toolu_${blockIdx}`,
                      name: tc.function?.name || 'tool',
                      input: {}
                    }
                  }));
                }
                if (tc.function?.arguments) {
                  controller.enqueue(sse('content_block_delta', {
                    type: 'content_block_delta',
                    index: toolBlocks.get(tcIdx),
                    delta: { type: 'input_json_delta', partial_json: tc.function.arguments }
                  }));
                }
              }
            }
          }
        }
        ensureStarted();
        closeOpenBlocks();
        controller.enqueue(sse('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: finishReason, stop_sequence: null },
          usage: { output_tokens: outputTokens }
        }));
        controller.enqueue(sse('message_stop', { type: 'message_stop' }));
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    }
  });
}
