import {
  routeChatCompletion,
  routeImageGeneration,
  routeEmbeddings
} from './router.js';
import {
  getSkill,
  listSkills,
  discoverRemoteMcpTools,
  callRemoteMcpTool
} from './skills.js';
import { getStatusSnapshot } from './state.js';

const BUILTIN_AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'gateway_status',
      description: 'Inspect live provider health, active keys, Workers AI Neurons, and auto-updated free model counts.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'gateway_list_skills',
      description: 'List available cloud coding and agent skills stored on the gateway.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'gateway_embed',
      description: 'Compute a vector embedding for a text snippet.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'gateway_generate_image',
      description: 'Generate an image from a prompt and return image metadata.',
      parameters: {
        type: 'object',
        properties: { prompt: { type: 'string' } },
        required: ['prompt']
      }
    }
  }
];

async function executeAgentTool(env, ctx, name, args, remoteToolMap) {
  if (name === 'gateway_status') {
    const snap = getStatusSnapshot(env);
    return JSON.stringify({
      bindings: snap.bindings,
      quota: {
        neuronsToday: snap.quota?.workersAiNeuronsToday,
        softCap: snap.quota?.workersAiSoftCap,
        savedTokensEst: snap.quota?.savedTokensEst
      },
      autoUpdate: snap.autoUpdate?.groupDiscoveryCounts
    });
  }
  if (name === 'gateway_list_skills') {
    return JSON.stringify(listSkills().map(s => ({ id: s.id, name: s.name, group: s.group, description: s.description })));
  }
  if (name === 'gateway_embed') {
    const r = await routeEmbeddings({ env, input: String(args?.text || '') });
    if (!r.ok) return JSON.stringify({ error: r.error });
    const vec = r.json?.data?.[0]?.embedding || [];
    return JSON.stringify({ provider: r.provider, model: r.model, dimensions: vec.length });
  }
  if (name === 'gateway_generate_image') {
    const r = await routeImageGeneration({ env, ctx, prompt: String(args?.prompt || '') });
    if (!r.ok) return JSON.stringify({ error: r.error });
    return JSON.stringify({ provider: r.provider, model: r.model, b64_len: r.json?.data?.[0]?.b64_json?.length || 0 });
  }

  const remote = remoteToolMap.get(name);
  if (remote) {
    const res = await callRemoteMcpTool(remote.mcpId, remote.originalName, args || {});
    return typeof res === 'string' ? res : JSON.stringify(res);
  }

  return JSON.stringify({ error: `Unknown tool: ${name}` });
}

export async function runGatewayAgentLoop({
  env,
  ctx,
  messages,
  group = 'agent',
  skillId = null,
  useMcps = null,
  maxSteps = 5,
  sessionKey = null
}) {
  const skill = getSkill(skillId);
  const resolvedGroup = skill?.group || group || 'agent';

  const workingMsgs = [...(messages || [])];
  if (skill) {
    workingMsgs.unshift({
      role: 'system',
      content: `[Active Skill: ${skill.name}]\n${skill.systemPrompt}`
    });
  }

  const remoteTools = (Array.isArray(useMcps) && useMcps.length === 0)
    ? []
    : await discoverRemoteMcpTools(Array.isArray(useMcps) ? useMcps : null);

  const remoteToolMap = new Map();
  const tools = [...BUILTIN_AGENT_TOOLS];
  for (const rt of remoteTools) {
    remoteToolMap.set(rt.namespacedName, rt);
    tools.push({
      type: 'function',
      function: {
        name: rt.namespacedName,
        description: rt.description,
        parameters: rt.inputSchema
      }
    });
  }

  const stepsCap = Math.min(Math.max(1, Number(maxSteps) || 5), 6);
  const toolTrace = [];
  let lastResult = null;

  for (let step = 1; step <= stepsCap; step++) {
    const res = await routeChatCompletion({
      env,
      ctx,
      payload: {
        model: resolvedGroup,
        messages: workingMsgs,
        tools,
        tool_choice: 'auto',
        stream: false,
        max_tokens: 2048
      },
      forcedGroup: resolvedGroup,
      sessionKey
    });

    if (!res.ok) return { ok: false, status: res.status || 503, error: res.error, toolTrace, attempts: res.attempts };
    lastResult = res;

    const msg = res.json?.choices?.[0]?.message || {};
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    if (!toolCalls.length) {
      return {
        ok: true,
        group: resolvedGroup,
        provider: res.provider,
        model: res.model,
        skill: skill?.id || null,
        steps: step,
        toolTrace,
        reply: msg.content || '',
        json: res.json
      };
    }

    workingMsgs.push({
      role: 'assistant',
      content: msg.content || null,
      tool_calls: toolCalls
    });

    for (const tc of toolCalls) {
      const fnName = tc.function?.name || 'unknown';
      let fnArgs = {};
      try { fnArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}; } catch {}
      const started = Date.now();
      let toolOut = '';
      let toolOk = true;
      try {
        toolOut = await executeAgentTool(env, ctx, fnName, fnArgs, remoteToolMap);
      } catch (err) {
        toolOk = false;
        toolOut = JSON.stringify({ error: err.message });
      }
      toolTrace.push({
        step,
        tool: fnName,
        args: fnArgs,
        ok: toolOk,
        durationMs: Date.now() - started,
        outputPreview: String(toolOut).slice(0, 200)
      });
      workingMsgs.push({
        role: 'tool',
        tool_call_id: tc.id || `call_${step}_${fnName}`,
        name: fnName,
        content: String(toolOut)
      });
    }
  }

  return {
    ok: true,
    group: resolvedGroup,
    provider: lastResult?.provider,
    model: lastResult?.model,
    skill: skill?.id || null,
    steps: stepsCap,
    maxStepsReached: true,
    toolTrace,
    reply: lastResult?.json?.choices?.[0]?.message?.content || '',
    json: lastResult?.json
  };
}
