'use strict';

const http = require('node:http');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');

async function mockOpenAI({ shellCommand = 'pwd', fixtureTool, captureRequest = false, models = ['gpt-6-luna', 'gpt-5.4-mini', 'gpt-6.2-sol'] } = {}) {
  const calls = [], requestShapes = [];
  let quotaExceeded = false;
  const key = randomUUID();
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      if (req.headers.authorization !== 'Bearer ' + key) return res.writeHead(401).end();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: models.map(id => ({id})) }));
    }
    let data = '';
    for await (const chunk of req) data += chunk;
    const request = JSON.parse(data);
    requestShapes.push({previousResponseId:Boolean(request.previous_response_id), itemReference:(request.input || []).some(item => item.type === 'item_reference')});
    calls.push({ path: req.url, model: request.model, stream: request.stream, authorized: req.headers.authorization === 'Bearer ' + key, effort: request.reasoning?.effort });
    if (captureRequest) calls.at(-1).request = request;
    if (quotaExceeded) { res.writeHead(429, {'Content-Type':'application/json'}); return res.end(JSON.stringify({error:{code:'insufficient_quota'}})); }
    if (fixtureTool) calls.at(-1).tools = (request.tools || []).map(t => t.name);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = value => res.write('data: ' + JSON.stringify(value) + '\n\n');
    const response = { id: 'resp_' + randomUUID(), model: request.model, created_at: Math.floor(Date.now()/1000) };
    send({ type: 'response.created', response });
    const last = request.input.at(-1);
    const file = last.content?.find?.(part => part.type === 'input_file');
    if (file) calls.at(-1).file = file;
    const text = JSON.stringify(last);
    if (text.includes('HOLD_FIXTURE')) return;
    const tool = last.type !== 'function_call_output' && (text.includes('ASK_FIXTURE') ? (fixtureTool?.name || 'bash') : (text.includes('TODO_FIXTURE') || text.includes('진행 중인 작업을 보여줘')) ? 'todowrite' : null);
    if (tool) {
      const args = fixtureTool && tool === fixtureTool.name ? fixtureTool.args : tool === 'bash' ? { command: shellCommand, description: '작업 폴더 확인' } : {
        todos: [{ content: '서버 연결 점검', status: 'completed', priority: 'high' },
          { content: '세션 응답 확인', status: 'in_progress', priority: 'medium' }]
      };
      const item = { type: 'function_call', id: 'fc_' + randomUUID(), call_id: 'call_' + randomUUID(), name: tool, arguments: '' };
      send({ type: 'response.output_item.added', output_index: 0, item });
      send({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: JSON.stringify(args) });
      send({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: JSON.stringify(args) });
      send({ type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed', arguments: JSON.stringify(args) } });
    } else {
      const item = { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', content: [] };
      const answer = last.type === 'function_call_output' ? '할 일 두 개를 정리했습니다. 서버 연결 점검을 마쳤고, 세션 응답을 확인하고 있습니다.' : '테스트 응답입니다. **OpenCode**에서 한국어 메시지를 처리했습니다.';
      send({ type: 'response.output_item.added', output_index: 0, item });
      send({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: answer });
      await new Promise(r => setTimeout(r, 350));
      send({ type: 'response.output_item.done', output_index: 0, item: { ...item, content: [{ type: 'output_text', text: answer }] } });
    }
    send({ type: 'response.completed', response: { ...response, status: 'completed', usage: { input_tokens: 230, output_tokens: 30, total_tokens: 260 } } });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { calls, requestShapes, apiKey: key, testEndpoint: 'http://127.0.0.1:' + server.address().port + '/v1',
    setQuotaExceeded(value) { quotaExceeded = value; },
    close() { server.close(); server.closeAllConnections(); } };
}

module.exports = { mockOpenAI };
