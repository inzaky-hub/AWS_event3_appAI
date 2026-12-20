import { Shell } from '@strands-agents/shell'

const shell = await Shell.create({
  binds: [{
    source: process.cwd(),
    destination: '/workspace',
    mode: 'direct',
  }],
  network: {
    access: 'all',
  },
  timeout: 30,
})

for (const command of [
  'curl -I https://example.com',
  'wget -qO- https://example.com',
  'ping example.com',
]) {
  const result = await shell.run(command)
  console.log(JSON.stringify({
    command,
    status: result.status,
    stdout: result.stdout.slice(0, 500),
    stderr: result.stderr.slice(0, 500),
  }))
}
