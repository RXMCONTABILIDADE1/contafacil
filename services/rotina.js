// services/rotina.js — Rotinas automáticas que não podem depender do relógio do servidor.
// No Render gratuito o servidor dorme depois de 15 min sem acesso, então um cron "às 7h" quase nunca roda.
// Por isso cada rotina também é disparada quando o sistema é aberto, e só roda uma vez por dia.
const { run, get } = require('../db/database');
const { hojeBR, horaBR } = require('./prazos');

// Marca "Em atraso" o que venceu e devolve para "Pendente" o que teve o vencimento adiado.
let ultimaAtualizacao = 0;
async function atualizarAtrasos({ forcar = false } = {}) {
  if (!forcar && Date.now() - ultimaAtualizacao < 5 * 60 * 1000) return;
  ultimaAtualizacao = Date.now();
  const hoje = hojeBR();
  await run(`UPDATE tarefas SET status='Em atraso', atualizado_em=CURRENT_TIMESTAMP
             WHERE vencimento < ? AND status IN ('Pendente','Em andamento')`, [hoje]);
  await run(`UPDATE tarefas SET status='Pendente', atualizado_em=CURRENT_TIMESTAMP
             WHERE vencimento >= ? AND status = 'Em atraso'`, [hoje]);
}

// Roda uma vez por dia (a partir das 6h de Brasília): avisos e e-mail.
let rodando = false, ultimaChecagem = 0;
async function rotinaDiaria({ forcar = false } = {}) {
  if (rodando) return;
  if (!forcar && Date.now() - ultimaChecagem < 10 * 60 * 1000) return;
  ultimaChecagem = Date.now();
  if (!forcar && horaBR() < 6) return;
  const hoje = hojeBR();
  rodando = true;
  try {
    await run(`CREATE TABLE IF NOT EXISTS rotinas (nome TEXT PRIMARY KEY, ultimo_dia DATE, ultimo_resultado TEXT, atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    const r = await get(`SELECT to_char(ultimo_dia,'YYYY-MM-DD') AS dia FROM rotinas WHERE nome='diaria'`);
    if (!forcar && r && r.dia === hoje) return;
    await run(`INSERT INTO rotinas (nome, ultimo_dia, atualizado_em) VALUES ('diaria', ?, CURRENT_TIMESTAMP)
               ON CONFLICT (nome) DO UPDATE SET ultimo_dia = EXCLUDED.ultimo_dia, atualizado_em = CURRENT_TIMESTAMP`, [hoje]);
    const resultado = [];
    await atualizarAtrasos({ forcar: true });
    const passos = [
      ['avisos de Opções', () => require('./opcoes').gerarNotificacoesOpcoes()],
      ['avisos de retificação', () => require('./retificacoes').gerarNotificacoesRetificacao()],
      ['e-mail diário', async () => {
        const email = require('./email');
        const cfg = await get('SELECT ativo FROM config_email WHERE id=1');
        if (cfg && Number(cfg.ativo) && email.meioDeEnvio()) return email.enviarAlertaDiario();
      }],
    ];
    for (const [nome, fn] of passos) {
      try { await fn(); resultado.push(nome + ': ok'); }
      catch (e) { resultado.push(nome + ': ' + e.message); console.error(`Rotina diária (${nome}):`, e.message); }
    }
    await run(`UPDATE rotinas SET ultimo_resultado=? WHERE nome='diaria'`, [resultado.join(' · ').slice(0, 1000)]);
  } catch (e) {
    console.error('Rotina diária:', e.message);
  } finally { rodando = false; }
}

// Middleware: a cada uso do sistema confere se as rotinas estão em dia (sem atrasar a resposta).
async function middleware(req, res, next) {
  try { await atualizarAtrasos(); } catch (e) { console.error('Atrasos:', e.message); }
  rotinaDiaria().catch(e => console.error('Rotina diária:', e.message));
  next();
}

module.exports = { atualizarAtrasos, rotinaDiaria, middleware };
