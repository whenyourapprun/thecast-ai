'use strict';

const http = require('node:http');
const { once } = require('node:events');

async function mockOllama({holdStream} = {}) {
  const calls = [];
  const tags = ['test:latest', 'test:thecast-64k', 'team/text:8b', 'vector:latest','remote:cloud'];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body || '{}');
    if (req.url === '/api/tags') return res.end(JSON.stringify({models:tags.map(name => ({name}))}));
    if (req.url === '/api/show') {
      const capabilities = data.model.startsWith('vector') ? ['embedding'] : ['completion','tools'];
      if (data.model.startsWith('test')) capabilities.push('vision');
      return res.end(JSON.stringify({capabilities, parameters:'num_ctx 65536'}));
    }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
    calls.push({model:data.model, auth:!!req.headers.authorization, stream:data.stream});
    res.writeHead(200, {'content-type':'text/event-stream'});
    const last = JSON.stringify(data.messages.at(-1));
    const content = last.includes('STEER_LOCAL') ? '로컬 추가 지시 수신' : '로컬 모델 테스트';
    for (const [delta, finish_reason] of [[{role:'assistant',content},null],[{},'stop']]) {
      const row = {id:'chatcmpl-test', object:'chat.completion.chunk', created:1, model:data.model, choices:[{index:0,delta,finish_reason}]};
      res.write('data: ' + JSON.stringify(row) + '\n\n');
      if (!finish_reason && last.includes('STREAM_FIXTURE')) await holdStream;
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server, 'listening');
  return {calls, tags, origin:'http://127.0.0.1:' + server.address().port,
    close() {server.close(); server.closeAllConnections();}};
}
module.exports = {mockOllama};
