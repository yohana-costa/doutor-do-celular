import app from './app';
import { config } from './config/env';
import { conciliar } from './services/pagamentos.service';

// Servidor da API (desenvolvimento local e VPS/Docker). Na Vercel quem atende e api/index.ts.
app.listen(config.port, () => {
  console.log(`Doutor do Celular, API em http://localhost:${config.port}`);
  console.log(`   Ambiente: ${config.nodeEnv}`);
  console.log(`   Health: http://localhost:${config.port}/api/health`);
});

// Pagamentos do site: confere os pendentes e cancela os vencidos a cada 2 minutos.
setTimeout(conciliar, 15 * 1000);
setInterval(conciliar, 2 * 60 * 1000);
