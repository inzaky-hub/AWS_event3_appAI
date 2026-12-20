import { createServer } from 'node:http'
import { getAtlasAgent } from './atlas-agent.js'

const port = Number(process.env.PORT ?? 8080)
const agent = await getAtlasAgent()

const server = createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json; charset=utf-8')

  if (request.method === 'GET' && request.url === '/ping') {
    response.writeHead(200)
    response.end(JSON.stringify({ status: 'Healthy' }))
    return
  }

  if (request.method === 'POST' && request.url === '/invocations') {
    let body = ''

    for await (const chunk of request) {
      body += chunk
    }

    try {
      const payload = JSON.parse(body || '{}') as {
        prompt?: string
        message?: string
      }
      const prompt = payload.prompt ?? payload.message ?? 'Présente-toi brièvement en français.'
      const result = await agent.invoke(prompt)
      const firstText = result.lastMessage.content.find(
        (block) => 'text' in block && typeof block.text === 'string',
      )

      response.writeHead(200)
      response.end(JSON.stringify({
        response: firstText && 'text' in firstText ? firstText.text : '',
      }))
    } catch (error) {
      response.writeHead(400)
      response.end(JSON.stringify({
        error: error instanceof Error ? error.message : 'Invocation failed',
      }))
    }
    return
  }

  response.writeHead(404)
  response.end(JSON.stringify({ error: 'Not found' }))
})

server.listen(port, '0.0.0.0', () => {
  console.log(`Atlas AgentCore server listening on port ${port}`)
})

function shutdown(): void {
  server.close(() => process.exit(0))
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
