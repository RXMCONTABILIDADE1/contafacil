require('dotenv').config();
const express = require('express');
const session = require('express-session');
const path = require('path');
const cron = require('node-cron');
const bcrypt = require('bcryptjs');

const { get, run, init } = require('./db/database');
const apiRouter = require('./routes/api');
const documentosRouter = require('./routes/documentos');
const portalRouter = require('./routes/portal');
const rotina = require('./services/rotina');
const { migrarChaveCertificados } = require('./services/sefaz');

// Monitor Fiscal (arquivo novo). Se por algum motivo faltar, o resto do sistema segue funcionando.
let monitorRouter = null;
try { monitorRouter = require('./routes/monitor'); } catch (e) { console.error('Monitor Fiscal indisponível:', e.message); }

// ---- SESSÕES NO BANCO (início) ----
// Antes as sessões ficavam na memória do servidor: a cada reinício (deploy ou "soneca" do servidor)
// todo mundo era deslogado. Agora ficam na tabela `sessoes` e a validade renova a cada uso.
const SESSAO_DIAS = 7;
class PgSessionStore extends session.Store {
  constructor() {
    super();
    this.pronto = null;
    const t = setInterval(() => this.limpar().catch(() => {}), 60 * 60 * 1000);
    if (t.unref) t.unref();
  }
  ensure() {
    if (!this.pronto) {
      this.pronto = run(`CREATE TABLE IF NOT EXISTS sessoes (sid TEXT PRIMARY KEY, sess TEXT NOT NULL, expira TIMESTAMPTZ NOT NULL)`)
        .catch(e => { this.pronto = null; throw e; });
    }
    return this.pronto;
  }
  expira(sess) {
    const e = sess && sess.cookie && sess.cookie.expires;
    const d = e ? new Date(e) : null;
    return d && !isNaN(d) ? d : new Date(Date.now() + SESSAO_DIAS * 86400000);
  }
  get(sid, cb) {
    this.ensure().then(() => get('SELECT sess, expira FROM sessoes WHERE sid=?', [sid]))
      .then(r => cb(null, r && new Date(r.expira) > new Date() ? JSON.parse(r.sess) : null)).catch(cb);
  }
  set(sid, sess, cb) {
    this.ensure().then(() => run(`INSERT INTO sessoes (sid, sess, expira) VALUES (?,?,?)
        ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expira = EXCLUDED.expira`, [sid, JSON.stringify(sess), this.expira(sess)]))
      .then(() => cb && cb(null)).catch(e => cb && cb(e));
  }
  touch(sid, sess, cb) {
    this.ensure().then(() => run('UPDATE sessoes SET expira=? WHERE sid=?', [this.expira(sess), sid]))
      .then(() => cb && cb(null)).catch(e => cb && cb(e));
  }
  destroy(sid, cb) {
    this.ensure().then(() => run('DELETE FROM sessoes WHERE sid=?', [sid]))
      .then(() => cb && cb(null)).catch(e => cb && cb(e));
  }
  limpar() { return this.ensure().then(() => run('DELETE FROM sessoes WHERE expira < ?', [new Date()])); }
}
// ---- SESSÕES NO BANCO (fim) ----

const app = express();
const PORT = process.env.PORT || 3000;
app.set('trust proxy', 1); // atrás do proxy do Render: pega o IP real do cliente (protocolo de entrega)
if (!process.env.SESSION_SECRET) console.warn('AVISO: defina SESSION_SECRET nas variáveis de ambiente do Render.');

app.use(express.json({ limit: '12mb' })); // 12 MB: envio de documentos (até 5 MB) vai em base64
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  store: new PgSessionStore(),
  secret: process.env.SESSION_SECRET || 'contafacil-secret-2024',
  resave: false,
  saveUninitialized: false,
  rolling: true, // renova a validade a cada uso: só desloga depois de SESSAO_DIAS sem abrir o sistema
  // No Render (HTTPS) o cookie só trafega criptografado
  cookie: { maxAge: SESSAO_DIAS * 24 * 60 * 60 * 1000, httpOnly: true, sameSite: 'lax', secure: !!process.env.RENDER }
}));

// ---- Limite de tentativas de senha (login e financeiro) ----
// 5 erros em 15 minutos por e-mail+IP, ou 20 por IP, bloqueiam novas tentativas por 15 minutos.
const TENTATIVAS = new Map();
const JANELA_MS = 15 * 60 * 1000;
function chavesTentativa(req, extra) { const ip = req.ip || 'ip'; return [`${ip}|${String(extra || '').toLowerCase()}`, ip]; }
function bloqueado(req, extra) {
  const agora = Date.now();
  const [k1, k2] = chavesTentativa(req, extra);
  const a = TENTATIVAS.get(k1), b = TENTATIVAS.get(k2);
  const ativo = (x, max) => x && agora - x.inicio < JANELA_MS && x.qtd >= max;
  if (ativo(a, 5)) return Math.ceil((a.inicio + JANELA_MS - agora) / 60000);
  if (ativo(b, 20)) return Math.ceil((b.inicio + JANELA_MS - agora) / 60000);
  return 0;
}
function registrarErro(req, extra) {
  const agora = Date.now();
  for (const k of chavesTentativa(req, extra)) {
    const x = TENTATIVAS.get(k);
    if (!x || agora - x.inicio >= JANELA_MS) TENTATIVAS.set(k, { inicio: agora, qtd: 1 }); else x.qtd++;
  }
  if (TENTATIVAS.size > 5000) for (const [k, x] of TENTATIVAS) if (agora - x.inicio >= JANELA_MS) TENTATIVAS.delete(k);
}
function limparErros(req, extra) { TENTATIVAS.delete(chavesTentativa(req, extra)[0]); }
app.locals.tentativas = { bloqueado, registrarErro, limparErros };

function autenticar(req, res, next) {
  if (req.session?.usuario) return next();
  if (req.originalUrl.startsWith('/api')) return res.status(401).json({ erro: 'Não autorizado' }); // originalUrl: dentro de app.use('/api') o req.path perde o prefixo
  res.redirect('/login');
}

app.get('/login', (req, res) => {
  if (req.session?.usuario) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/login', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase(), senha = String(req.body.senha || '');
    const min = bloqueado(req, email);
    if (min) return res.status(429).json({ erro: `Muitas tentativas. Tente de novo em ${min} minuto(s).` });
    const usuario = await get('SELECT * FROM usuarios WHERE lower(email)=?', [email]);
    if (!usuario || !(await bcrypt.compare(senha, usuario.senha))) {
      registrarErro(req, email);
      return res.status(401).json({ erro: 'E-mail ou senha incorretos' });
    }
    limparErros(req, email);
    // Nova sessão a cada login (evita reaproveitar um identificador antigo)
    req.session.regenerate(err => {
      if (err) return res.status(500).json({ erro: 'Não foi possível iniciar a sessão.' });
      req.session.usuario = { id: usuario.id, nome: usuario.nome, email: usuario.email };
      req.session.save(() => res.json({ ok: true, nome: usuario.nome }));
    });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});

app.post('/logout', (req, res) => { req.session.destroy(); res.json({ ok: true }); });
app.get('/api/me', (req, res) => {
  if (!req.session?.usuario) return res.status(401).json({ erro: 'Não autenticado' });
  res.json(req.session.usuario);
});

// Troca a senha de login do usuário logado (exige a senha atual)
app.post('/api/minha-senha', autenticar, async (req, res) => {
  try {
    const atual = String(req.body.atual || ''), nova = String(req.body.nova || '');
    if (nova.length < 8) return res.status(400).json({ erro: 'A nova senha precisa ter pelo menos 8 caracteres.' });
    if (nova === 'admin123') return res.status(400).json({ erro: 'Escolha uma senha diferente da senha padrão.' });
    const min = bloqueado(req, 'minha-senha');
    if (min) return res.status(429).json({ erro: `Muitas tentativas. Tente de novo em ${min} minuto(s).` });
    const u = await get('SELECT senha FROM usuarios WHERE id=?', [req.session.usuario.id]);
    if (!u || !(await bcrypt.compare(atual, u.senha))) { registrarErro(req, 'minha-senha'); return res.status(400).json({ erro: 'Senha atual incorreta.' }); }
    await run('UPDATE usuarios SET senha=? WHERE id=?', [await bcrypt.hash(nova, 10), req.session.usuario.id]);
    if (apiRouter.limparAvisos) apiRouter.limparAvisos();
    res.json({ mensagem: 'Senha de login alterada' });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});
// Avisa a tela se o usuário ainda está com a senha padrão
app.get('/api/senha-padrao', autenticar, async (req, res) => {
  try {
    const u = await get('SELECT senha FROM usuarios WHERE id=?', [req.session.usuario.id]);
    res.json({ padrao: !!(u && (await bcrypt.compare('admin123', u.senha))) });
  } catch(e) { res.status(500).json({ erro: e.message }); }
});

app.use('/portal', portalRouter); // portal do cliente: acesso por link pessoal, sem login
app.use('/api', autenticar, rotina.middleware); // atrasos sempre em dia + rotina diária, mesmo se o servidor dormiu
if (monitorRouter) app.use('/api/monitor-fiscal', autenticar, monitorRouter);
app.use('/api', autenticar, documentosRouter);
app.use('/api', autenticar, apiRouter);
app.get('/', autenticar, (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// Se o servidor estiver acordado nesses horários, as rotinas rodam na hora certa.
// Se estiver dormindo, rodam assim que o sistema for aberto (rotina.middleware).
cron.schedule('5 0 * * *', () => rotina.atualizarAtrasos({ forcar: true }).catch(e => console.error('Atrasos:', e.message)), { timezone: 'America/Sao_Paulo' });
cron.schedule('5 7 * * *', () => rotina.rotinaDiaria({ forcar: false }).catch(e => console.error('Rotina diária:', e.message)), { timezone: 'America/Sao_Paulo' });

// Rota para um agendador externo gratuito (ex.: cron-job.org) acordar o sistema às 7h e rodar a rotina.
// Só funciona com a variável ROTINA_TOKEN definida no Render: GET /rotina/<ROTINA_TOKEN>
app.get('/rotina/:token', async (req, res) => {
  if (!process.env.ROTINA_TOKEN || req.params.token !== process.env.ROTINA_TOKEN) return res.status(404).end();
  await rotina.atualizarAtrasos({ forcar: true }).catch(() => {});
  await rotina.rotinaDiaria().catch(() => {});
  res.json({ ok: true });
});

process.on('unhandledRejection', e => console.error('Erro não tratado:', e && e.message ? e.message : e));

init().then(async () => {
  try { await migrarChaveCertificados(); } catch (e) { console.error('Chave dos certificados:', e.message); }
  rotina.atualizarAtrasos({ forcar: true }).catch(e => console.error('Atrasos:', e.message));
  setTimeout(() => rotina.rotinaDiaria().catch(() => {}), 20000);
  app.listen(PORT, () => {
    console.log('');
    console.log('╔══════════════════════════════════════════╗');
    console.log('║   ContaFácil — Sistema de Obrigações     ║');
    console.log('╠══════════════════════════════════════════╣');
    console.log(`║  Acesse:  http://localhost:${PORT}            ║`);
    console.log('╚══════════════════════════════════════════╝');
    console.log('');
  });
}).catch(err => { console.error('Erro ao iniciar:', err); process.exit(1); });
