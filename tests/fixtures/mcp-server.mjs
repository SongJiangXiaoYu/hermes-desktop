// 一个真的最小 MCP server:在 stdio 上说 JSON-RPC 2.0。
// 验收「MCP server 管理」的热重载用 —— 起真进程,不走假对象。
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');

process.stdin.on('data', (chunk) => {
  for (const line of chunk.toString().split('\n')) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (typeof msg.id !== 'number') continue;   // 通知类消息不用回
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0', id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'fake-mcp', version: '1.0.0' }
        }
      });
    } else if (msg.method === 'tools/list') {
      send({
        jsonrpc: '2.0', id: msg.id,
        result: {
          tools: [{
            name: 'echo',
            description: '回声',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } }
          }]
        }
      });
    } else if (msg.method === 'tools/call') {
      const args = (msg.params && msg.params.arguments) || {};
      send({
        jsonrpc: '2.0', id: msg.id,
        result: { content: [{ type: 'text', text: 'echo:' + (args.text || '') }] }
      });
    }
  }
});

process.stdin.resume();