import { routeChatCompletion, computeRouteDeadlineAt } from './router.js';

export function extractJsonString(rawText) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fence ? fence[1].trim() : trimmed;

  try {
    return { parsed: JSON.parse(candidate), rawJson: candidate };
  } catch {}

  // Attempt substring extraction from first { or [ to matching last } or ]
  const firstObj = candidate.indexOf('{');
  const firstArr = candidate.indexOf('[');
  const start = firstObj === -1 ? firstArr : (firstArr === -1 ? firstObj : Math.min(firstObj, firstArr));
  if (start === -1) return null;

  const lastObj = candidate.lastIndexOf('}');
  const lastArr = candidate.lastIndexOf(']');
  const end = Math.max(lastObj, lastArr);
  if (end <= start) return null;

  const slice = candidate.slice(start, end + 1);
  try {
    return { parsed: JSON.parse(slice), rawJson: slice };
  } catch {
    return null;
  }
}

function validateAgainstSchema(parsed, schema) {
  if (!schema || typeof schema !== 'object') return { valid: true };
  if (schema.type === 'object' && (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))) {
    return { valid: false, reason: 'Expected JSON object' };
  }
  if (schema.type === 'array' && !Array.isArray(parsed)) {
    return { valid: false, reason: 'Expected JSON array' };
  }
  if (Array.isArray(schema.required) && parsed && typeof parsed === 'object') {
    const missing = schema.required.filter(k => !(k in parsed));
    if (missing.length) {
      return { valid: false, reason: `Missing required fields: ${missing.join(', ')}` };
    }
  }
  return { valid: true };
}

export async function executeStructuredJson({ env, ctx, payload, forcedGroup = null, sessionKey = null, schema = null, deadlineAt = null }) {
  const overallDeadlineAt = deadlineAt || computeRouteDeadlineAt(env);
  const schemaText = schema ? `\nRequired JSON Schema:\n${JSON.stringify(schema)}` : '';
  const systemRule = `You MUST respond ONLY with valid JSON (no markdown fences, no commentary).${schemaText}`;

  const enrichedPayload = {
    ...payload,
    stream: false,
    messages: [
      { role: 'system', content: systemRule },
      ...(payload.messages || [])
    ]
  };

  const first = await routeChatCompletion({ env, ctx, payload: enrichedPayload, forcedGroup, sessionKey, deadlineAt: overallDeadlineAt });
  if (!first.ok) return first;

  const rawContent = first.json?.choices?.[0]?.message?.content || '';
  const extracted = extractJsonString(rawContent);
  if (extracted) {
    const check = validateAgainstSchema(extracted.parsed, schema);
    if (check.valid) {
      return {
        ...first,
        jsonStatus: 'VALIDATED',
        parsed: extracted.parsed,
        json: {
          ...first.json,
          choices: [{
            ...first.json.choices[0],
            message: { ...first.json.choices[0].message, content: JSON.stringify(extracted.parsed) }
          }]
        }
      };
    }
  }

  // Single automated repair pass if first model returned malformed JSON
  const repairPayload = {
    ...enrichedPayload,
    temperature: 0,
    messages: [
      ...enrichedPayload.messages,
      { role: 'assistant', content: rawContent },
      { role: 'user', content: `Your previous output was not valid JSON matching the schema. Output ONLY valid raw JSON now.${schemaText}` }
    ]
  };

  const second = await routeChatCompletion({ env, ctx, payload: repairPayload, forcedGroup: 'agent', sessionKey: null, deadlineAt: overallDeadlineAt });
  if (!second.ok) return first;

  const repairedContent = second.json?.choices?.[0]?.message?.content || '';
  const extracted2 = extractJsonString(repairedContent);
  if (extracted2 && validateAgainstSchema(extracted2.parsed, schema).valid) {
    return {
      ...second,
      jsonStatus: 'REPAIRED',
      parsed: extracted2.parsed,
      json: {
        ...second.json,
        choices: [{
          ...second.json.choices[0],
          message: { ...second.json.choices[0].message, content: JSON.stringify(extracted2.parsed) }
        }]
      }
    };
  }

  return {
    ok: false,
    status: 422,
    group: first.group,
    error: 'Upstream model output could not be parsed into valid JSON matching schema.'
  };
}
