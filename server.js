import { createApp } from './src/app.js';
import { configFromEnv } from './src/config.js';

const config = configFromEnv(process.env);
const app = await createApp(config);
app.server.listen(config.port, config.host, () => {
  console.log(`Brian's Streaming Music is running at ${config.publicUrl || `http://localhost:${config.port}`}`);
  console.log(`Data folder: ${config.dataDir}`);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => app.close().then(() => process.exit(0)));
}
