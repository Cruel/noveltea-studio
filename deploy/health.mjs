import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
try {
  if (process.argv[2] === 'controller') {
    const token = (await readFile(process.env.NT_SANDBOX_TOKEN_FILE, 'utf8')).trim()
    await new Promise((resolve, reject) => {
      const req = request({ socketPath: process.env.NT_SANDBOX_SOCKET, path: '/health',
        headers: { Authorization: 'Bearer ' + token }, timeout: 3000 }, res => {
        res.resume()
        res.on('end', () => res.statusCode === 200 ? resolve() : reject(new Error('Not ready')))
      })
      req.on('error', reject)
      req.on('timeout', () => req.destroy())
      req.end()
    })
  } else {
    const agent = process.argv[2] === 'agent'
    const response = await fetch(agent ? 'http://127.0.0.1:3001/health' : 'http://127.0.0.1:3000/login', {
      headers: agent ? { Authorization: 'Bearer ' + process.env.NT_AGENT_RPC_TOKEN } : {},
      signal: AbortSignal.timeout(3000),
    })
    if (!response.ok) throw new Error('Not ready')
    await response.body?.cancel()
  }
} catch { process.exitCode = 1 }
