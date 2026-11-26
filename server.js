const { createServer } = require('node:http');
const next = require('next');

const port = Number.parseInt(process.env.PORT || '3000', 10);
const app = next({ dev: false, hostname: 'localhost', port });
const handle = app.getRequestHandler();

app.prepare().then(() => {
  createServer((request, response) => {
    handle(request, response).catch((error) => {
      console.error('Next.js request failed:', error);
      if (!response.headersSent) response.statusCode = 500;
      response.end('Internal Server Error');
    });
  }).listen(port, () => {
    console.log(`Alex23-AI is listening on port ${port}`);
  });
}).catch((error) => {
  console.error('Next.js failed to start:', error);
  process.exit(1);
});
