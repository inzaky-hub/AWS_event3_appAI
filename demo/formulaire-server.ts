import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const pagePath = resolve(process.cwd(), 'demo', 'index.html')
const port = 4173

const server = createServer(async (_request, response) => {
  try {
    const page = await readFile(pagePath)
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end(page)
  } catch {
    response.writeHead(500)
    response.end('Impossible de charger le formulaire.')
  }
})

server.listen(port, '127.0.0.1', () => {
  console.log(`Formulaire Atlas disponible: http://localhost:${port}`)
})
