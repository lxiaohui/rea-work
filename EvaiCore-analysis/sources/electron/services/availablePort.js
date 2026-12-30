const net = require('net')

function probePort(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const selectedPort = server.address().port
      server.close((error) => error ? reject(error) : resolve(selectedPort))
    })
  })
}

async function findAvailablePort(startPort, maxAttempts = 100, probe = probePort) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await probe(startPort + attempt)
    } catch (error) {
      if (error.code === 'EACCES') return probe(0)
      if (error.code !== 'EADDRINUSE') throw error
    }
  }
  throw new Error(`Could not find available port after ${maxAttempts} attempts`)
}

module.exports = { findAvailablePort, probePort }
