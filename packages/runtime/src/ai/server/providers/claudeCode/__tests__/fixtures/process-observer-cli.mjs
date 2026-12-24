import { createInterface } from 'node:readline';

const sessionId = 'a7980c20-8e91-474c-87f1-aae313607cab';
const send = frame => process.stdout.write(`${JSON.stringify(frame)}\n`);
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'control_request' && frame.request.subtype === 'initialize') {
    send({ type: 'control_response', response: {
      subtype: 'success', request_id: frame.request_id,
      response: { commands: [], models: [], agents: [], account: {}, output_style: 'default', available_output_styles: [] },
    } });
  }
  if (frame.type === 'user') {
    send({ type: 'system', subtype: 'init', session_id: sessionId, tools: [], mcp_servers: [], model: 'fixture' });
    send({ type: 'result', subtype: 'success', session_id: sessionId, is_error: false, result: String(process.pid) });
  }
});
