/**
 * 将场景的 mock.steps 编译为 VidaiMock 的 OpenAI chat Tera 模板。
 * 按请求中 messages 的长度分档输出指定 tool_call，超过步数即收敛为纯文本，
 * 避免 VidaiMock 内建模板「永远只调第一个工具 + 空参数 {}」的限制。
 */
function renderToolCall(step) {
  const name = String(step.tool || '').replace(/"/g, '\\"');
  const inner = JSON.stringify(step.arguments ?? {});
  const argsLiteral = JSON.stringify(inner); // 合法 JSON 字符串字面量，值为 inner
  return `{
  "id": "chatcmpl-{{ uuid() }}",
  "object": "chat.completion",
  "created": {{ timestamp() }},
  "model": "{{ model }}",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": null,
        "refusal": null,
        "annotations": [],
        "tool_calls": [
          {
            "id": "call_mock_{{ random_int(min=1000, max=9999) }}",
            "type": "function",
            "function": { "name": "${name}", "arguments": ${argsLiteral} }
          }
        ]
      },
      "logprobs": null,
      "finish_reason": "tool_calls"
    }
  ],
  "usage": {{ u::openai(o=usage_override, input=51, output=14, reasoning=0) }},
  "service_tier": "default",
  "system_fingerprint": "fp_roost_harness"
}`;
}

function renderText(content, fingerprint = 'fp_roost_harness') {
  const literal = JSON.stringify(String(content));
  return `{
  "id": "chatcmpl-{{ uuid() }}",
  "object": "chat.completion",
  "created": {{ timestamp() }},
  "model": "{{ model }}",
  "choices": [
    {
      "index": 0,
      "message": { "role": "assistant", "content": ${literal}, "refusal": null, "annotations": [] },
      "logprobs": null,
      "finish_reason": "stop"
    }
  ],
  "usage": {{ u::openai(o=usage_override, input=10, output=10, reasoning=0) }},
  "service_tier": "default",
  "system_fingerprint": "${fingerprint}"
}`;
}

export function compileScenarioTemplate(scenario) {
  const steps = scenario.mock?.steps || [];
  const baseMessages = Number(scenario.mock?.baseMessages ?? 2);
  const head = '{% import "usage/macros.j2" as u -%}\n';
  if (!steps.length) {
    return head + renderText(scenario.mock?.finalText || 'This is a mock response from roost-test-harness.');
  }
  const branches = [];
  steps.forEach((step, i) => {
    const threshold = baseMessages + 2 * i;
    branches.push(
      `{% elif json.tools is defined and json.tools | length > 0 and json.messages | default(value=[]) | length <= ${threshold} %}\n` +
      renderToolCall(step)
    );
  });
  const condition = `json.tools is defined and json.tools | length > 0 and json.messages | default(value=[]) | length <= ${baseMessages}`;
  return head +
    `{% if ${condition} %}\n` + renderToolCall(steps[0]) + '\n' +
    branches.slice(1).join('\n') + '\n' +
    `{% else %}\n` + renderText(scenario.mock?.finalText || 'Based on the tool results, here is the answer.') + '\n{% endif %}\n';
}

/**
 * Anthropic Messages 协议（DSH 打包版默认 DeepSeek provider 走 /v1/messages）的场景模板。
 * 与 OpenAI 模板共享同一套 scenario.mock.steps；首轮下发指定 tool_use + 参数，
 * 见到 tool_result 后收敛为纯文本，避免无限 tool 循环。
 */
export function compileAnthropicTemplates(scenario) {
  const step = (scenario.mock?.steps || [])[0] || {};
  const name = JSON.stringify(String(step.tool || 'mock_tool'));
  const argsLiteral = JSON.stringify(JSON.stringify(step.arguments ?? {}));
  const finalText = JSON.stringify(String(scenario.mock?.finalText || 'Based on the tool results, here is the answer.'));
  const cond = 'json.tools is defined and json.tools | length > 0 and not has_tool_result(messages=json.messages | default(value=[]), provider="anthropic")';
  const head = '{% import "usage/macros.j2" as u -%}\n';

  const message = head + `{% if ${cond} %}
{
  "id": "msg_{{ uuid }}",
  "type": "message",
  "role": "assistant",
  "model": "{{ model | default(value='claude-haiku-4-5-20251001') }}",
  "content": [
    {
      "type": "tool_use",
      "id": "toolu_{{ uuid }}",
      "name": ${name},
      "input": ${argsLiteral},
      "caller": { "type": "direct" }
    }
  ],
  "stop_reason": "tool_use",
  "stop_sequence": null,
  "stop_details": null,
  "usage": {{ u::anthropic(o=usage_override, input=16, output=10) }}
}
{% else %}
{
  "id": "msg_{{ uuid }}",
  "type": "message",
  "role": "assistant",
  "model": "{{ model | default(value='claude-haiku-4-5-20251001') }}",
  "content": [{ "type": "text", "text": ${finalText} }],
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "stop_details": null,
  "usage": {{ u::anthropic(o=usage_override, input=16, output=10) }}
}
{% endif %}
`;

  const start = head + `{% set is_tool_mode = ${cond} -%}
event: message_start
data: {"type":"message_start","message":{"id":"msg_{{ uuid }}","type":"message","role":"assistant","content":[],"model":"{{ model | default(value='claude-haiku-4-5-20251001') }}","stop_reason":null,"stop_sequence":null,"stop_details":null,"usage":{{ u::anthropic(o=usage_override, input=16, output=1) }}}}

event: content_block_start
{% if is_tool_mode -%}
data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_{{ uuid }}","name":${name},"input":{}}}
{%- else -%}
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}
{%- endif %}

event: ping
data: {"type":"ping"}
`;

  const delta = `{% set is_tool_mode = ${cond} -%}
event: content_block_delta
{% if is_tool_mode -%}
data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":${argsLiteral}}}
{%- else -%}
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":""}}
{%- endif %}
`;

  const stop = head + `event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
{% if ${cond} -%}
data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null,"stop_details":null},"usage":{{ u::anthropic_delta(o=usage_override, input=16, output=13) }}}
{%- else -%}
data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null,"stop_details":null},"usage":{{ u::anthropic_delta(o=usage_override, input=16, output=13) }}}
{%- endif %}

event: message_stop
data: {"type":"message_stop"}
`;

  return {
    'roost-anthropic.json.j2': message,
    'roost-anthropic-start.json.j2': start,
    'roost-anthropic-delta.json.j2': delta,
    'roost-anthropic-stop.json.j2': stop,
  };
}
