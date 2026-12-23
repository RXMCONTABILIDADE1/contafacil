const express = require('express');
const router = express.Router();
const { run, get, all } = require('../db/database');
const { enviarTesteEmail } = require('../services/email');
const sefaz = require('../services/sefaz');
const opc = require('../services/opcoes');
const bcrypt = require('bcryptjs');
const { consultarCnpj, cnpjValido, normCnpj, fmtCnpj } = require('../services/cnpj');
const { listarRetificacoes } = require('../services/retificacoes');
const prazos = require('../services/prazos');
const { hojeBR } = prazos;
const { atualizarAtrasos } = require('../services/rotina');
const { meioDeEnvio, enviarAlertaDiario } = require('../services/email');
const { removerDuplicatas, criarIndicesUnicos, pool } = require('../db/database');

// Competência retroativa: a competência MM/AAAA vence no mês seguinte.
// vencCompetencia(9, 2026, 20) -> '2026-10-20' (dia ajustado ao último dia do mês, se preciso)
function vencCompetencia(mes, ano, dia) {
  let m = Number(mes) + 1, a = Number(ano);
  if (m > 12) { m = 1; a++; }
  const ultimo = new Date(a, m, 0).getDate();
  return `${a}-${String(m).padStart(2,'0')}-${String(Math.min(dia, ultimo)).padStart(2,'0')}`;
}
// Competência que se trabalha agora = mês anterior ao atual (fuso de Brasília)
function competenciaAtual() {
  const h = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  let m = h.getMonth(), a = h.getFullYear();   // getMonth() já é o mês anterior em base 1
  if (m === 0) { m = 12; a--; }
  return { mes: m, ano: a, texto: `${String(m).padStart(2,'0')}/${a}` };
}

// TAREFAS
router.get('/tarefas', async (req, res) => {
  try {
    const { regime, status, cliente_id, competencia, de, ate } = req.query;
    // Só tarefas de clientes ativos (cliente inativado guarda o histórico, mas sai das listas)
    let sql = `SELECT t.*, c.nome as cliente_nome, c.codigo as cliente_codigo, c.regime as cliente_regime FROM tarefas t JOIN clientes c ON t.cliente_id=c.id AND c.ativo=1 WHERE 1=1`;
    const params = [];
    if (regime && regime !== 'todos') { sql += ' AND t.regime=?'; params.push(regime); }
    if (status && status !== 'todos') { sql += ' AND t.status=?'; params.push(status); }
    if (cliente_id) { sql += ' AND t.cliente_id=?'; params.push(Number(cliente_id)); }
    if (competencia) { sql += ' AND t.competencia=?'; params.push(String(competencia)); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(de || '')) { sql += ' AND t.vencimento>=?'; params.push(de); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(ate || '')) { sql += ' AND t.vencimento<=?'; params.push(ate); }
    sql += ' ORDER BY t.vencimento ASC';
    res.json(await all(sql, params));
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.get('/tarefas/urgentes', async (req, res) => {
  try {
    const limite = prazos.somaDias(hojeBR(), 7);
    const rows = await all(`SELECT t.*, c.nome as cliente_nome, c.codigo as cliente_codigo, c.regime as cliente_regime FROM tarefas t JOIN clientes c ON t.cliente_id=c.id AND c.ativo=1 WHERE t.status!='Concluído' AND (t.vencimento<=? OR t.status='Em atraso') ORDER BY t.vencimento ASC LIMIT 20`, [limite]);
    res.json(rows);
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.get('/tarefas/:id', async (req, res) => {
  try {
    const t = await get('SELECT * FROM tarefas WHERE id=?', [req.params.id]);
    if (!t) return res.status(404).json({erro:'Tarefa não encontrada'});
    res.json(t);
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/tarefas', async (req, res) => {
  try {
    const { nome, cliente_id, regime, vencimento, status, responsavel, observacoes, competencia } = req.body;
    if (!nome || !cliente_id || !vencimento) return res.status(400).json({erro:'Campos obrigatórios faltando'});
    const hoje = hojeBR();
    const statusFinal = status || (vencimento < hoje ? 'Em atraso' : 'Pendente');
    const result = await run('INSERT INTO tarefas (nome,cliente_id,regime,vencimento,status,responsavel,observacoes,competencia) VALUES (?,?,?,?,?,?,?,?) RETURNING id',
      [nome, cliente_id, regime||'Simples Nacional', vencimento, statusFinal, responsavel||'', observacoes||'', competencia||'']);
    const newId = result.lastID || result.rows?.[0]?.id;
    res.json({id: newId, mensagem:'Tarefa criada'});
  } catch(e) {
    if (e.code === '23505') return res.status(409).json({erro: 'Esse cliente já tem essa obrigação nessa competência.'});
    res.status(500).json({erro: e.message});
  }
});

router.put('/tarefas/:id', async (req, res) => {
  try {
    const { nome, vencimento, status, responsavel, observacoes, competencia, regime } = req.body;
    await run('UPDATE tarefas SET nome=?,vencimento=?,status=?,responsavel=?,observacoes=?,competencia=?,regime=?,atualizado_em=CURRENT_TIMESTAMP WHERE id=?',
      [nome, vencimento, status, responsavel||'', observacoes||'', competencia||'', regime, req.params.id]);
    await atualizarAtrasos({ forcar: true });
    res.json({mensagem:'Tarefa atualizada'});
  } catch(e) {
    if (e.code === '23505') return res.status(409).json({erro: 'Esse cliente já tem essa obrigação nessa competência.'});
    res.status(500).json({erro: e.message});
  }
});

router.patch('/tarefas/:id/status', async (req, res) => {
  try {
    const { status } = req.body;
    if (status === 'Concluído') {
      // Guarda a data da entrega (não sobrescreve se já tinha)
      await run(`UPDATE tarefas SET status='Concluído', entrega_em=COALESCE(entrega_em, ?::date), atualizado_em=CURRENT_TIMESTAMP WHERE id=?`, [hojeBR(), req.params.id]);
    } else {
      await run('UPDATE tarefas SET status=?,atualizado_em=CURRENT_TIMESTAMP WHERE id=?', [status, req.params.id]);
      await atualizarAtrasos({ forcar: true });
    }
    res.json({mensagem:'Status atualizado'});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// BAIXA EM LOTE (tela Competência): conclui várias de uma vez, com data e recibo opcionais
router.post('/tarefas/concluir-lote', async (req, res) => {
  try {
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(Number).filter(n => n > 0);
    if (!ids.length) return res.status(400).json({erro: 'Nenhuma obrigação selecionada.'});
    if (ids.length > 1000) return res.status(400).json({erro: 'Selecione no máximo 1000 de uma vez.'});
    const data = /^\d{4}-\d{2}-\d{2}$/.test(req.body.entrega_em || '') ? req.body.entrega_em : hojeBR();
    const recibo = String(req.body.recibo || '').trim().slice(0, 120) || null;
    const r = await run(`UPDATE tarefas SET status='Concluído', entrega_em=?::date, entrega_recibo=COALESCE(?, entrega_recibo), atualizado_em=CURRENT_TIMESTAMP
                         WHERE id = ANY(?::int[]) AND status<>'Concluído'`, [data, recibo, ids]);
    res.json({mensagem: `${r.changes} obrigação(ões) concluída(s)`, concluidas: r.changes});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// Desfaz a baixa: volta para Pendente (ou Em atraso, se já venceu)
router.post('/tarefas/reabrir-lote', async (req, res) => {
  try {
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(Number).filter(n => n > 0);
    if (!ids.length) return res.status(400).json({erro: 'Nenhuma obrigação selecionada.'});
    const r = await run(`UPDATE tarefas SET status = CASE WHEN vencimento < ?::date THEN 'Em atraso' ELSE 'Pendente' END,
                         entrega_em=NULL, entrega_recibo=NULL, atualizado_em=CURRENT_TIMESTAMP WHERE id = ANY(?::int[]) AND status='Concluído'`, [hojeBR(), ids]);
    res.json({mensagem: `${r.changes} obrigação(ões) reaberta(s)`, reabertas: r.changes});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// TELA COMPETÊNCIA: clientes x obrigações de uma competência (MM/AAAA)
router.get('/competencia', async (req, res) => {
  try {
    const comp = /^\d{2}\/\d{4}$/.test(req.query.comp || '') ? req.query.comp : competenciaAtual().texto;
    const linhas = await all(`SELECT t.id, t.nome, t.status, to_char(t.vencimento,'YYYY-MM-DD') AS vencimento,
        to_char(t.entrega_em,'YYYY-MM-DD') AS entrega_em, t.entrega_recibo, t.ret_status,
        c.id AS cliente_id, c.nome AS cliente_nome, c.codigo AS cliente_codigo, c.regime AS cliente_regime
      FROM tarefas t JOIN clientes c ON c.id=t.cliente_id AND c.ativo=1
      WHERE t.competencia=? ORDER BY c.nome, t.vencimento`, [comp]);
    // Ordem das colunas: pelo vencimento mais cedo de cada obrigação
    const ordem = {};
    for (const l of linhas) if (!ordem[l.nome] || l.vencimento < ordem[l.nome]) ordem[l.nome] = l.vencimento;
    const obrigacoes = Object.keys(ordem).sort((a, b) => ordem[a].localeCompare(ordem[b]) || a.localeCompare(b));
    const porCliente = new Map();
    for (const l of linhas) {
      if (!porCliente.has(l.cliente_id)) porCliente.set(l.cliente_id, { id: l.cliente_id, nome: l.cliente_nome, codigo: l.cliente_codigo, regime: l.cliente_regime, tarefas: {} });
      porCliente.get(l.cliente_id).tarefas[l.nome] = { id: l.id, status: l.status, vencimento: l.vencimento, entrega_em: l.entrega_em, recibo: l.entrega_recibo, ret: l.ret_status };
    }
    res.json({ competencia: comp, atual: competenciaAtual().texto, hoje: hojeBR(), obrigacoes, vencimentos: ordem, clientes: [...porCliente.values()] });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.delete('/tarefas/:id', async (req, res) => {
  try {
    await run('DELETE FROM tarefas WHERE id=?', [req.params.id]);
    res.json({mensagem:'Tarefa removida'});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// RETIFICAÇÕES
router.get('/retificacoes', async (req, res) => {
  try { res.json(await listarRetificacoes(req.query.status || 'Pendente')); }
  catch(e) { res.status(500).json({erro: e.message}); }
});

// Entregou no prazo, mas precisa retificar: conta como concluída e entra na lista de retificações
router.post('/tarefas/:id/retificar', async (req, res) => {
  try {
    const { motivo, prazo, entrega_em, entrega_recibo } = req.body;
    if (!String(motivo || '').trim()) return res.status(400).json({ erro: 'Informe o motivo da retificação.' });
    await run(`UPDATE tarefas SET status='Concluído', ret_status='Pendente', ret_motivo=?, ret_prazo=?,
               entrega_em=COALESCE(?::date, entrega_em, CURRENT_DATE), entrega_recibo=COALESCE(NULLIF(?,''), entrega_recibo),
               ret_feita_em=NULL, ret_recibo=NULL, atualizado_em=CURRENT_TIMESTAMP WHERE id=?`,
      [motivo.trim(), prazo || null, entrega_em || null, entrega_recibo || '', req.params.id]);
    res.json({ mensagem: 'Marcada para retificar' });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/tarefas/:id/retificada', async (req, res) => {
  try {
    const { data, recibo } = req.body;
    await run(`UPDATE tarefas SET ret_status='Retificada', ret_feita_em=COALESCE(?::date, CURRENT_DATE), ret_recibo=?, atualizado_em=CURRENT_TIMESTAMP WHERE id=?`,
      [data || null, recibo || null, req.params.id]);
    res.json({ mensagem: 'Retificação registrada' });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/tarefas/:id/retificar/cancelar', async (req, res) => {
  try {
    await run(`UPDATE tarefas SET ret_status=NULL, ret_motivo=NULL, ret_prazo=NULL, ret_feita_em=NULL, ret_recibo=NULL WHERE id=?`, [req.params.id]);
    res.json({ mensagem: 'Retificação removida' });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// CONSULTA DE CNPJ (várias fontes, com reserva)
router.get('/cnpj/:cnpj', async (req, res) => {
  try {
    const r = await consultarCnpj(req.params.cnpj);
    if (r.erro) return res.status(r.status || 400).json({ erro: r.erro });
    res.json(r.dados);
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// CCT — convenções coletivas (clientes com folha)
const CCT_CAMPOS = ['categoria','sindicato_laboral','sindicato_laboral_cnpj','sindicato_patronal','registro_mte',
  'vigencia_inicio','vigencia_fim','data_base','piso','reajuste','link','observacoes','cnae','cnae_descricao','municipio','uf'];

async function cctLinha(clienteId) {
  return get(`SELECT k.*, c.id AS cliente_id, c.nome, c.codigo, c.regime, c.cnpj, c.uf AS cliente_uf
    FROM clientes c LEFT JOIN cct_clientes k ON k.cliente_id = c.id WHERE c.id = ?`, [clienteId]);
}

router.get('/cct', async (req, res) => {
  try {
    const rows = await all(`SELECT k.*, c.id AS cliente_id, c.nome, c.codigo, c.regime, c.cnpj, c.uf AS cliente_uf,
        EXISTS(SELECT 1 FROM tarefas t WHERE t.cliente_id = c.id AND t.nome IN ('e-Social','Folha de Pagamento')) AS tem_folha
      FROM clientes c LEFT JOIN cct_clientes k ON k.cliente_id = c.id
      WHERE c.ativo = 1 AND (k.id IS NOT NULL OR c.tem_folha = 1 OR EXISTS(SELECT 1 FROM tarefas t WHERE t.cliente_id = c.id AND t.nome IN ('e-Social','Folha de Pagamento')))
      ORDER BY c.nome`);
    res.json(rows);
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// Consulta o CNPJ do cliente e grava atividade (CNAE) e município, que definem a categoria/sindicato
router.post('/cct/:clienteId/pesquisar', async (req, res) => {
  try {
    const c = await get('SELECT id, cnpj FROM clientes WHERE id = ?', [req.params.clienteId]);
    if (!c) return res.status(404).json({ erro: 'Cliente não encontrado' });
    if (!c.cnpj) return res.status(400).json({ erro: 'Cadastre o CNPJ do cliente para pesquisar a CCT.' });
    const r = await consultarCnpj(c.cnpj);
    if (r.erro) return res.status(r.status || 400).json({ erro: r.erro });
    const d = r.dados;
    await run(`INSERT INTO cct_clientes (cliente_id, cnae, cnae_descricao, municipio, uf, consultado_em, atualizado_em)
      VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT (cliente_id) DO UPDATE SET cnae = EXCLUDED.cnae, cnae_descricao = EXCLUDED.cnae_descricao,
        municipio = EXCLUDED.municipio, uf = EXCLUDED.uf, consultado_em = CURRENT_TIMESTAMP, atualizado_em = CURRENT_TIMESTAMP`,
      [c.id, String(d.cnae_fiscal || '').replace(/\D/g, ''), d.cnae_fiscal_descricao || '', d.municipio || '', d.uf || '']);
    res.json({ ...(await cctLinha(c.id)), fonte: d.fonte, razao_social: d.razao_social });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.put('/cct/:clienteId', async (req, res) => {
  try {
    const id = Number(req.params.clienteId);
    const c = await get('SELECT id FROM clientes WHERE id = ?', [id]);
    if (!c) return res.status(404).json({ erro: 'Cliente não encontrado' });
    const v = CCT_CAMPOS.map(k => {
      let x = req.body[k];
      if (x === '' || x === undefined) return null;
      if (k === 'piso' || k === 'reajuste') { x = parseFloat(String(x).replace(',', '.')); return isFinite(x) ? x : null; }
      return String(x).trim();
    });
    await run(`INSERT INTO cct_clientes (cliente_id, ${CCT_CAMPOS.join(', ')}, atualizado_em)
      VALUES (?, ${CCT_CAMPOS.map(() => '?').join(', ')}, CURRENT_TIMESTAMP)
      ON CONFLICT (cliente_id) DO UPDATE SET ${CCT_CAMPOS.map(k => `${k} = EXCLUDED.${k}`).join(', ')}, atualizado_em = CURRENT_TIMESTAMP`,
      [id, ...v]);
    res.json(await cctLinha(id));
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.delete('/cct/:clienteId', async (req, res) => {
  try {
    await run('DELETE FROM cct_clientes WHERE cliente_id = ?', [req.params.clienteId]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// CLIENTES
router.get('/clientes', async (req, res) => {
  try {
    const rows = await all(`SELECT c.*,
      to_char(c.pgr_validade,'YYYY-MM-DD') AS pgr_validade, to_char(c.pcmso_validade,'YYYY-MM-DD') AS pcmso_validade, to_char(c.aso_validade,'YYYY-MM-DD') AS aso_validade,
      (SELECT COUNT(*) FROM tarefas WHERE cliente_id=c.id AND status='Em atraso') as qtd_atraso,
      (SELECT COUNT(*) FROM tarefas WHERE cliente_id=c.id AND status='Pendente') as qtd_pendente,
      (SELECT COUNT(*) FROM tarefas WHERE cliente_id=c.id AND status='Concluído') as qtd_concluido,
      (SELECT COUNT(*) FROM tarefas WHERE cliente_id=c.id) as qtd_total
      FROM clientes c WHERE c.ativo=1 ORDER BY c.nome`);
    res.json(rows);
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// Cria as obrigações que faltam de um cliente numa competência (regras em services/prazos.js).
// Não duplica: se já existe a mesma obrigação na mesma competência, pula.
async function criarObrigacoesCliente(cliente, mes, ano) {
  const competencia = `${String(mes).padStart(2,'0')}/${ano}`;
  const hoje = hojeBR();
  let criadas = 0, ignoradas = 0;
  for (const ob of prazos.obrigacoesDoCliente(cliente, mes, ano)) {
    const existe = await get('SELECT id FROM tarefas WHERE cliente_id=? AND nome=? AND competencia=?', [cliente.id, ob.nome, competencia]);
    if (existe) { ignoradas++; continue; }
    const r = await run(`INSERT INTO tarefas (nome,cliente_id,regime,vencimento,status,competencia) VALUES (?,?,?,?,?,?)
                         ON CONFLICT DO NOTHING RETURNING id`,
      [ob.nome, cliente.id, cliente.regime, ob.venc, ob.venc < hoje ? 'Em atraso' : 'Pendente', competencia]);
    if (r.changes) criadas++; else ignoradas++;
  }
  return { criadas, ignoradas };
}
const semAcentoNome = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// Procura cliente ativo com o mesmo CNPJ ou o mesmo nome (ignora acento, caixa e pontuação)
async function clienteRepetido(nome, cnpj, ignorarId) {
  const c14 = normCnpj(cnpj);
  const ativos = await all(`SELECT id, nome, cnpj, codigo FROM clientes WHERE ativo=1 AND id <> ?`, [ignorarId || 0]);
  const porCnpj = c14.length === 14 && ativos.find(x => normCnpj(x.cnpj) === c14);
  if (porCnpj) return { motivo: 'CNPJ', cliente: porCnpj };
  const n = semAcentoNome(nome);
  const porNome = n && ativos.find(x => semAcentoNome(x.nome) === n);
  if (porNome) return { motivo: 'nome', cliente: porNome };
  return null;
}
const msgRepetido = r => `Já existe um cliente com esse ${r.motivo}: ${r.cliente.nome}${r.cliente.codigo ? ' (Nº ' + String(r.cliente.codigo).padStart(3, '0') + ')' : ''}. Cadastro não feito.`;

// PGR, PCMSO e ASO: marca + validade (data AAAA-MM-DD ou vazio)
const SST_DOCS = ['pgr', 'pcmso', 'aso'];
const dataOuNulo = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
async function salvarSst(id, b) {
  for (const d of SST_DOCS) {
    const tem = !!b[d];
    await run(`UPDATE clientes SET ${d}=?, ${d}_validade=? WHERE id=?`, [tem ? 1 : 0, tem ? dataOuNulo(b[d + '_validade']) : null, id]);
  }
}
async function criarCliente({ nome, cnpj, regime, segmento, responsavel, email, folha, tem_folha, honorario, uf, whatsapp, elevador, seguro_vida, comprovante_atlas, ...resto }) {
    folha = !!(folha || tem_folha);
    const result = await run('INSERT INTO clientes (nome,cnpj,regime,segmento,responsavel,email,honorario,uf,whatsapp,tem_folha,elevador,seguro_vida,comprovante_atlas) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id',
      [nome, cnpj||'', regime, segmento||'', responsavel||'', email||'', honorario||0, uf||'', whatsapp||'', folha?1:0, elevador?1:0, (elevador&&seguro_vida)?1:0, (elevador&&comprovante_atlas)?1:0]);
    const clienteId = result.lastID || result.rows?.[0]?.id;
    await salvarSst(clienteId, resto);

    // Todo cliente novo entra direto na campanha de opções (set–dez = ano seguinte)
    const agora = new Date();
    const anoCampanha = agora.getMonth() >= 8 ? agora.getFullYear() + 1 : agora.getFullYear();
    let campanha = null;
    try { campanha = await incluirNaCampanha(anoCampanha, { cliente_id: clienteId }); } catch (e) { console.error('Campanha opções:', e.message); }

    const mesRef = hojeBR().slice(0, 7);                     // mês atual: usado só nos honorários
    const comp = competenciaAtual();                          // obrigações: competência do mês anterior
    const { criadas } = await criarObrigacoesCliente({ id: clienteId, regime, tem_folha: folha ? 1 : 0 }, comp.mes, comp.ano);
    if(honorario && honorario > 0) {
      await run('INSERT INTO financeiro (cliente_id,mes_referencia,valor,status) VALUES (?,?,?,?) ON CONFLICT DO NOTHING RETURNING id',
        [clienteId, mesRef, honorario, 'Pendente']);
    }
    return {id: clienteId, mensagem:'Cliente cadastrado', obrigacoes_criadas: criadas, campanha_opcoes: campanha ? anoCampanha : null};
}

router.post('/clientes', async (req, res) => {
  try {
    if (!req.body.nome || !req.body.regime) return res.status(400).json({erro:'Nome e regime obrigatórios'});
    const rep = await clienteRepetido(req.body.nome, req.body.cnpj);
    if (rep) return res.status(409).json({ erro: msgRepetido(rep), repetido: rep.cliente });
    res.json(await criarCliente(req.body));
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// IMPORTAÇÃO EM MASSA (a tela lê o CSV e envia as linhas já organizadas)
const REGIMES_VALIDOS = ['MEI', 'Simples Nacional', 'Lucro Presumido', 'Lucro Real', 'Associação'];
router.post('/clientes/importar', async (req, res) => {
  try {
    const linhas = Array.isArray(req.body?.clientes) ? req.body.clientes : null;
    if (!linhas || !linhas.length) return res.status(400).json({erro:'Nenhum cliente para importar'});
    if (linhas.length > 300) return res.status(400).json({erro:'Envie no máximo 300 clientes por vez'});
    const existentes = await all(`SELECT cnpj, nome FROM clientes WHERE ativo=1`);
    const jaTem = new Set(existentes.map(c => normCnpj(c.cnpj)).filter(Boolean));
    const nomesTem = new Set(existentes.map(c => semAcentoNome(c.nome)).filter(Boolean));
    let criados = 0; const ignorados = [];
    for (let i = 0; i < linhas.length; i++) {
      const l = linhas[i] || {}; const n = i + 1;
      const nome = String(l.nome || '').trim().slice(0, 200);
      const cnpjNum = normCnpj(l.cnpj);
      if (!nome) { ignorados.push({linha: n, motivo: 'Sem nome'}); continue; }
      if (!REGIMES_VALIDOS.includes(l.regime)) { ignorados.push({linha: n, nome, motivo: 'Regime inválido'}); continue; }
      if (cnpjNum && (cnpjNum.length !== 14 || !cnpjValido(cnpjNum))) { ignorados.push({linha: n, nome, motivo: 'CNPJ inválido'}); continue; }
      if (cnpjNum && jaTem.has(cnpjNum)) { ignorados.push({linha: n, nome, motivo: 'CNPJ já cadastrado'}); continue; }
      if (nomesTem.has(semAcentoNome(nome))) { ignorados.push({linha: n, nome, motivo: 'Nome já cadastrado'}); continue; }
      try {
        await criarCliente({
          nome, regime: l.regime, cnpj: cnpjNum ? fmtCnpj(cnpjNum) : '',
          segmento: String(l.segmento || '').slice(0, 100), responsavel: String(l.responsavel || '').slice(0, 100),
          email: String(l.email || '').slice(0, 120), whatsapp: String(l.whatsapp || '').replace(/[^\d+() -]/g, '').slice(0, 25),
          honorario: Math.max(0, Number(l.honorario) || 0), uf: String(l.uf || '').toUpperCase().slice(0, 2), folha: !!l.folha
        });
        if (cnpjNum) jaTem.add(cnpjNum);
        nomesTem.add(semAcentoNome(nome));
        criados++;
      } catch (e) { ignorados.push({linha: n, nome, motivo: 'Erro ao salvar: ' + e.message}); }
    }
    res.json({criados, ignorados});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.put('/clientes/:id', async (req, res) => {
  try {
    const { nome, cnpj, regime, segmento, responsavel, email, honorario, uf, whatsapp } = req.body;
    const rep = await clienteRepetido(nome, cnpj, Number(req.params.id));
    if (rep) return res.status(409).json({ erro: msgRepetido(rep).replace('Cadastro não feito.', 'Alteração não salva.'), repetido: rep.cliente });
    const antes = await get('SELECT tem_folha, regime FROM clientes WHERE id=?', [req.params.id]);
    await run('UPDATE clientes SET nome=?,cnpj=?,regime=?,segmento=?,responsavel=?,email=?,honorario=?,uf=?,whatsapp=COALESCE(?,whatsapp) WHERE id=?',
      [nome, cnpj||'', regime, segmento||'', responsavel||'', email||'', honorario||0, uf||'', whatsapp === undefined ? null : String(whatsapp), req.params.id]);
    let folhaCriadas = 0;
    if (req.body.tem_folha !== undefined) await salvarSst(req.params.id, req.body);
    if (req.body.tem_folha !== undefined) {
      const folha = !!req.body.tem_folha, elev = !!req.body.elevador;
      await run('UPDATE clientes SET tem_folha=?, elevador=?, seguro_vida=?, comprovante_atlas=? WHERE id=?',
        [folha?1:0, elev?1:0, (elev&&req.body.seguro_vida)?1:0, (elev&&req.body.comprovante_atlas)?1:0, req.params.id]);
      // Passou a ter funcionários: cria a folha da competência atual (se ainda não existir)
      if (folha && antes && !Number(antes.tem_folha)) {
        const comp = competenciaAtual();
        folhaCriadas = (await criarObrigacoesCliente({ id: Number(req.params.id), regime, tem_folha: 1 }, comp.mes, comp.ano)).criadas;
      }
    }
    // Salvar pelo cadastro completo tira a marca de pré-cadastro quando o CNPJ foi informado
    if (normCnpj(cnpj).length === 14) await run('UPDATE clientes SET pre_cadastro=0 WHERE id=?', [req.params.id]);
    res.json({mensagem: folhaCriadas ? `Cliente atualizado · ${folhaCriadas} obrigações de folha criadas` : 'Cliente atualizado', folha_criadas: folhaCriadas});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// Inativar (não apaga nada): o cliente sai das listas, mas tarefas, entregas e honorários ficam guardados.
router.delete('/clientes/:id', async (req, res) => {
  try {
    await run('UPDATE clientes SET ativo=0, inativado_em=CURRENT_TIMESTAMP WHERE id=?', [req.params.id]);
    res.json({mensagem:'Cliente inativado. O histórico foi mantido e ele pode ser reativado em Clientes > Inativos.'});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.get('/clientes/inativos', async (req, res) => {
  try {
    res.json(await all(`SELECT c.id, c.codigo, c.nome, c.cnpj, c.regime, to_char(c.inativado_em,'YYYY-MM-DD') AS inativado_em,
        (SELECT COUNT(*)::int FROM tarefas t WHERE t.cliente_id=c.id) AS qtd_tarefas,
        (SELECT COUNT(*)::int FROM financeiro f WHERE f.cliente_id=c.id) AS qtd_financeiro
      FROM clientes c WHERE c.ativo=0 ORDER BY c.nome`));
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/clientes/:id/reativar', async (req, res) => {
  try {
    const c = await get('SELECT id, nome, cnpj FROM clientes WHERE id=? AND ativo=0', [req.params.id]);
    if (!c) return res.status(404).json({erro: 'Cliente inativo não encontrado.'});
    const rep = await clienteRepetido(c.nome, c.cnpj, c.id);
    if (rep) return res.status(409).json({erro: msgRepetido(rep).replace('Cadastro não feito.', 'Reativação não feita.')});
    await run('UPDATE clientes SET ativo=1, inativado_em=NULL WHERE id=?', [c.id]);
    await atualizarAtrasos({ forcar: true });
    res.json({mensagem: `${c.nome} reativado`});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// AGENDA
router.get('/agenda', async (req, res) => {
  try {
    const { data } = req.query;
    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }); // data de Brasília
    const dataFiltro = data || hoje;

    // Buscar itens da agenda do dia
    const itens = await all(`
      SELECT a.*, COALESCE(c.nome, a.cliente_avulso) as cliente_nome, c.codigo as cliente_codigo, c.regime as cliente_regime, to_char(a.prazo,'YYYY-MM-DD') as prazo
      FROM agenda a
      LEFT JOIN clientes c ON a.cliente_id = c.id
      WHERE a.data = ?
      ORDER BY a.concluido ASC, a.prioridade DESC, a.hora ASC
    `, [dataFiltro]);

    // Buscar tarefas que vencem hoje e não estão na agenda
    const tarefasHoje = await all(`
      SELECT t.*, c.nome as cliente_nome, c.codigo as cliente_codigo, c.regime as cliente_regime
      FROM tarefas t
      JOIN clientes c ON t.cliente_id = c.id AND c.ativo = 1
      WHERE t.vencimento = ? AND t.status != 'Concluído'
      AND t.id NOT IN (SELECT tarefa_id FROM agenda WHERE tarefa_id IS NOT NULL AND data = ?)
    `, [dataFiltro, dataFiltro]);

    // Mover itens não concluídos de dias anteriores para hoje
    const atrasados = await all(`
      SELECT a.*, COALESCE(c.nome, a.cliente_avulso) as cliente_nome, c.codigo as cliente_codigo, c.regime as cliente_regime, to_char(a.prazo,'YYYY-MM-DD') as prazo
      FROM agenda a
      LEFT JOIN clientes c ON a.cliente_id = c.id
      WHERE a.data < ? AND a.concluido = 0
      ORDER BY a.data ASC, a.hora ASC
    `, [dataFiltro]);

    res.json({ itens, tarefasHoje, atrasados, data: dataFiltro });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/agenda', async (req, res) => {
  try {
    const { titulo, descricao, data, hora, tipo, cliente_id, prioridade } = req.body;
    if (!titulo || !data) return res.status(400).json({erro:'Título e data obrigatórios'});
    const avulso = cliente_id ? null : (String(req.body.cliente_avulso || '').trim().slice(0, 120) || null);
    const prazo = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.prazo || '')) ? req.body.prazo : null;
    const result = await run('INSERT INTO agenda (titulo,descricao,data,hora,tipo,cliente_id,prioridade,cliente_avulso,prazo) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id',
      [titulo, descricao||'', data, hora||'', tipo||'interno', cliente_id||null, prioridade||'normal', avulso, prazo]);
    res.json({id: result.lastID || result.rows?.[0]?.id, mensagem:'Item adicionado à agenda'});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.patch('/agenda/:id/concluir', async (req, res) => {
  try {
    const { concluido } = req.body;
    await run('UPDATE agenda SET concluido=? WHERE id=?', [concluido?1:0, req.params.id]);
    res.json({mensagem: concluido ? 'Concluído!' : 'Reaberto'});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.patch('/agenda/:id/adiar', async (req, res) => {
  try {
    const { data } = req.body;
    await run('UPDATE agenda SET data=? WHERE id=?', [data, req.params.id]);
    res.json({mensagem:'Item adiado'});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.delete('/agenda/:id', async (req, res) => {
  try {
    await run('DELETE FROM agenda WHERE id=?', [req.params.id]);
    res.json({mensagem:'Item removido'});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// SENHA DO FINANCEIRO — desbloqueio vale 15 min e renova a cada uso
const FIN_MINUTOS = 15;
async function senhaFinHash() { return (await get('SELECT senha_hash FROM config_financeiro WHERE id=1'))?.senha_hash || null; }
function finLiberado(req) { return (req.session.finAte || 0) > Date.now(); }
function liberarFin(req) { req.session.finAte = Date.now() + FIN_MINUTOS * 60000; }

router.use('/financeiro', (req, res, next) => {
  if (!finLiberado(req)) return res.status(403).json({ erro: 'Financeiro bloqueado. Digite a senha.', bloqueado: true });
  liberarFin(req); next();
});

router.get('/fin-senha/status', async (req, res) => {
  try { res.json({ definida: !!(await senhaFinHash()), liberado: finLiberado(req) }); }
  catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/fin-senha/entrar', async (req, res) => {
  try {
    const t = req.app.locals.tentativas;
    const min = t && t.bloqueado(req, 'financeiro');
    if (min) return res.status(429).json({ erro: `Muitas tentativas. Tente de novo em ${min} minuto(s).` });
    const hash = await senhaFinHash();
    if (!hash) return res.status(400).json({ erro: 'Crie a senha do financeiro primeiro.' });
    if (!(await bcrypt.compare(String(req.body.senha || ''), hash))) { t && t.registrarErro(req, 'financeiro'); return res.status(400).json({ erro: 'Senha incorreta.' }); }
    t && t.limparErros(req, 'financeiro');
    liberarFin(req); res.json({ ok: true });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// Cria a senha (primeiro acesso) ou troca: exige a senha atual do financeiro OU a senha de login
router.post('/fin-senha/definir', async (req, res) => {
  try {
    const nova = String(req.body.nova || '');
    if (nova.length < 4) return res.status(400).json({ erro: 'A senha precisa ter pelo menos 4 caracteres.' });
    const hash = await senhaFinHash();
    if (hash) {
      const atualOk = req.body.atual && bcrypt.compareSync(String(req.body.atual), hash);
      const u = await get('SELECT senha FROM usuarios WHERE id=?', [req.session.usuario.id]);
      const loginOk = req.body.senha_login && u && bcrypt.compareSync(String(req.body.senha_login), u.senha);
      if (!atualOk && !loginOk) return res.status(400).json({ erro: 'Senha atual (ou senha de login) incorreta.' });
    }
    await run(`INSERT INTO config_financeiro (id, senha_hash, atualizado_em) VALUES (1, ?, CURRENT_TIMESTAMP)
               ON CONFLICT (id) DO UPDATE SET senha_hash = EXCLUDED.senha_hash, atualizado_em = CURRENT_TIMESTAMP`, [bcrypt.hashSync(nova, 10)]);
    liberarFin(req); res.json({ ok: true, mensagem: hash ? 'Senha do financeiro alterada' : 'Senha do financeiro criada' });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/fin-senha/bloquear', (req, res) => { req.session.finAte = 0; res.json({ ok: true }); });

// FINANCEIRO
router.get('/financeiro', async (req, res) => {
  try {
    const mes = /^\d{4}-\d{2}$/.test(req.query.mes || '') ? req.query.mes : hojeBR().slice(0,7);
    // Valor do mês = o que foi lançado naquele mês (um reajuste depois não muda o passado).
    // Entram os clientes ativos com honorário e qualquer cliente que tenha lançamento no mês (mesmo inativado depois).
    const rows = await all(`
      SELECT c.id as cliente_id, c.nome, c.codigo, c.regime, COALESCE(f.valor, c.honorario) AS honorario, c.honorario AS honorario_atual, c.ativo,
        f.id as fin_id, f.status as fin_status, f.valor as fin_valor, f.data_pagamento, f.observacao
      FROM clientes c
      LEFT JOIN financeiro f ON f.cliente_id=c.id AND f.mes_referencia=?
      WHERE (c.ativo=1 AND c.honorario > 0) OR f.id IS NOT NULL
      ORDER BY c.nome`, [mes]);
    const total = rows.reduce((s,r) => s + (parseFloat(r.honorario)||0), 0);
    const recebido = rows.filter(r=>r.fin_status==='Pago').reduce((s,r) => s + (parseFloat(r.fin_valor||r.honorario)||0), 0);
    res.json({rows, total, recebido, pendente: total - recebido, mes});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/financeiro/pagar', async (req, res) => {
  try {
    const { cliente_id, mes_referencia, valor, observacao } = req.body;
    if (!/^\d{4}-\d{2}$/.test(mes_referencia || '')) return res.status(400).json({erro:'Mês inválido'});
    const existing = await get('SELECT id FROM financeiro WHERE cliente_id=? AND mes_referencia=?', [cliente_id, mes_referencia]);
    if(existing) {
      await run('UPDATE financeiro SET status=?,valor=?,data_pagamento=CURRENT_DATE,observacao=? WHERE id=?',
        ['Pago', valor, observacao||'', existing.id]);
    } else {
      await run('INSERT INTO financeiro (cliente_id,mes_referencia,valor,status,data_pagamento,observacao) VALUES (?,?,?,?,CURRENT_DATE,?) RETURNING id',
        [cliente_id, mes_referencia, valor, 'Pago', observacao||'']);
    }
    res.json({mensagem:'Pagamento registrado'});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/financeiro/cancelar', async (req, res) => {
  try {
    const { cliente_id, mes_referencia } = req.body;
    await run('UPDATE financeiro SET status=?,data_pagamento=NULL WHERE cliente_id=? AND mes_referencia=?',
      ['Pendente', cliente_id, mes_referencia]);
    res.json({mensagem:'Pagamento cancelado'});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/financeiro/gerar-mes', async (req, res) => {
  try {
    const { mes_referencia } = req.body;
    if (!/^\d{4}-\d{2}$/.test(mes_referencia || '')) return res.status(400).json({erro:'Mês inválido'});
    const clientes = await all('SELECT id, honorario FROM clientes WHERE ativo=1 AND honorario > 0');
    let criados = 0;
    for(const c of clientes) {
      const existing = await get('SELECT id FROM financeiro WHERE cliente_id=? AND mes_referencia=?', [c.id, mes_referencia]);
      if(!existing) {
        const r = await run('INSERT INTO financeiro (cliente_id,mes_referencia,valor,status) VALUES (?,?,?,?) ON CONFLICT DO NOTHING RETURNING id',
          [c.id, mes_referencia, c.honorario, 'Pendente']);
        if (r.changes) criados++;
      }
    }
    res.json({mensagem:`${criados} registros criados para ${mes_referencia}`});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// NOTIFICAÇÕES
router.get('/notificacoes', async (req, res) => {
  try {
    const notificacoes = await all('SELECT * FROM notificacoes ORDER BY criado_em DESC LIMIT 50');
    const r = await get('SELECT COUNT(*) as c FROM notificacoes WHERE lida=0');
    res.json({notificacoes, nao_lidas: r.c});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.patch('/notificacoes/:id/ler', async (req, res) => {
  try {
    await run('UPDATE notificacoes SET lida=1 WHERE id=?', [req.params.id]);
    res.json({mensagem:'Lida'});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/notificacoes/ler-todas', async (req, res) => {
  try {
    await run('UPDATE notificacoes SET lida=1');
    res.json({mensagem:'Todas lidas'});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// CONFIG EMAIL
router.get('/config-email', async (req, res) => {
  try {
    const cfg = await get(`SELECT *, to_char(ultimo_envio_em AT TIME ZONE 'America/Sao_Paulo','DD/MM/YYYY HH24:MI') AS ultimo_envio_fmt FROM config_email WHERE id=1`);
    res.json({ ...cfg, meio_envio: meioDeEnvio() });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/config-email/enviar-agora', async (req, res) => {
  try {
    const r = await enviarAlertaDiario({ forcar: true });
    res.json({ mensagem: r.enviado ? `Resumo enviado para ${r.destino} (${r.quantidade} obrigações)` : r.motivo, ...r });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.put('/config-email', async (req, res) => {
  try {
    const { email_escritorio, dias_antecedencia, frequencia, alerta_atraso, copiar_cliente, ativo } = req.body;
    await run('UPDATE config_email SET email_escritorio=?,dias_antecedencia=?,frequencia=?,alerta_atraso=?,copiar_cliente=?,ativo=? WHERE id=1',
      [email_escritorio, dias_antecedencia||5, frequencia||'Semanal', alerta_atraso?1:0, copiar_cliente?1:0, ativo?1:0]);
    res.json({mensagem:'Configuração salva'});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/config-email/testar', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({erro:'Informe o e-mail'});
    await enviarTesteEmail(email);
    res.json({mensagem:`E-mail de teste enviado para ${email}`});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// DASHBOARD
router.get('/dashboard', async (req, res) => {
  try {
    const [total,atraso,pendente,concluido,andamento,clientes_sn,clientes_lp,nao_lidas] = await Promise.all([
      get("SELECT COUNT(*)::int as c FROM tarefas t JOIN clientes c ON c.id=t.cliente_id AND c.ativo=1"),
      get("SELECT COUNT(*)::int as c FROM tarefas t JOIN clientes c ON c.id=t.cliente_id AND c.ativo=1 WHERE t.status='Em atraso'"),
      get("SELECT COUNT(*)::int as c FROM tarefas t JOIN clientes c ON c.id=t.cliente_id AND c.ativo=1 WHERE t.status='Pendente'"),
      get("SELECT COUNT(*)::int as c FROM tarefas t JOIN clientes c ON c.id=t.cliente_id AND c.ativo=1 WHERE t.status='Concluído'"),
      get("SELECT COUNT(*)::int as c FROM tarefas t JOIN clientes c ON c.id=t.cliente_id AND c.ativo=1 WHERE t.status='Em andamento'"),
      get("SELECT COUNT(*) as c FROM clientes WHERE regime='Simples Nacional' AND ativo=1"),
      get("SELECT COUNT(*) as c FROM clientes WHERE regime='Lucro Presumido' AND ativo=1"),
      get("SELECT COUNT(*) as c FROM notificacoes WHERE lida=0"),
    ]);
    // Visão do mês corrente (competência MM/AAAA) e da carteira
    const competencia = competenciaAtual().texto;   // competência trabalhada agora (mês anterior)
    const hojeIso = hojeBR();
    const em7Iso = prazos.somaDias(hojeIso, 7);
    const em30Iso = prazos.somaDias(hojeIso, 30);
    const [mesStatus, mesObrig, cliAtraso, regimes, ativos, pre, semana] = await Promise.all([
      all(`SELECT t.status, COUNT(*)::int AS qtd FROM tarefas t JOIN clientes c ON c.id=t.cliente_id AND c.ativo=1 WHERE t.competencia=? GROUP BY t.status`, [competencia]),
      all(`SELECT t.nome, COUNT(*)::int AS total, SUM(CASE WHEN t.status='Concluído' THEN 1 ELSE 0 END)::int AS feitas,
                  SUM(CASE WHEN t.status='Em atraso' THEN 1 ELSE 0 END)::int AS atraso, MIN(t.vencimento) AS venc
           FROM tarefas t JOIN clientes c ON c.id=t.cliente_id AND c.ativo=1 WHERE t.competencia=? GROUP BY t.nome ORDER BY MIN(t.vencimento), t.nome`, [competencia]),
      all(`SELECT c.id, c.nome, c.codigo, COUNT(*)::int AS qtd, MIN(t.vencimento) AS mais_antiga
           FROM tarefas t JOIN clientes c ON c.id=t.cliente_id AND c.ativo=1 WHERE t.status='Em atraso'
           GROUP BY c.id, c.nome, c.codigo ORDER BY COUNT(*) DESC, MIN(t.vencimento) LIMIT 10`),
      all(`SELECT regime, COUNT(*)::int AS qtd FROM clientes WHERE ativo=1 GROUP BY regime ORDER BY COUNT(*) DESC`),
      get(`SELECT COUNT(*)::int AS c FROM clientes WHERE ativo=1`),
      get(`SELECT COUNT(*)::int AS c FROM clientes WHERE ativo=1 AND COALESCE(pre_cadastro,0)=1`),
      get(`SELECT COUNT(*)::int AS c FROM tarefas t JOIN clientes c ON c.id=t.cliente_id AND c.ativo=1 WHERE t.status<>'Concluído' AND t.vencimento BETWEEN ? AND ?`, [hojeIso, em7Iso]),
    ]);
    const retificar = (await listarRetificacoes('Pendente')).slice(0, 8);
    // PGR / PCMSO / ASO vencidos ou vencendo em até 30 dias
    const sstLinhas = await all(`SELECT id, nome, codigo, pgr, to_char(pgr_validade,'YYYY-MM-DD') AS pgr_validade, pcmso, to_char(pcmso_validade,'YYYY-MM-DD') AS pcmso_validade, aso, to_char(aso_validade,'YYYY-MM-DD') AS aso_validade FROM clientes
      WHERE ativo=1 AND ((pgr=1 AND pgr_validade <= CURRENT_DATE + 30) OR (pcmso=1 AND pcmso_validade <= CURRENT_DATE + 30) OR (aso=1 AND aso_validade <= CURRENT_DATE + 30))`);
    const sst = [];
    sstLinhas.forEach(c => SST_DOCS.forEach(d => { if (c[d] && c[d + '_validade']) { const val = String(c[d + '_validade']).slice(0, 10); if (val <= em30Iso) sst.push({ cliente_id: c.id, nome: c.nome, codigo: c.codigo, doc: d.toUpperCase(), validade: val }); } }));
    sst.sort((a, b) => a.validade.localeCompare(b.validade));
    const retTotal = await get(`SELECT COUNT(*)::int AS c FROM tarefas t JOIN clientes c ON c.id=t.cliente_id AND c.ativo=1 WHERE t.ret_status='Pendente'`);
    res.json({total:total.c,atraso:atraso.c,pendente:pendente.c,concluido:concluido.c,andamento:andamento.c,clientes_sn:clientes_sn.c,clientes_lp:clientes_lp.c,nao_lidas:nao_lidas.c,
      retificar, retificar_total: retTotal.c,
      competencia, mes_status: mesStatus, mes_obrigacoes: mesObrig, clientes_atraso: cliAtraso, regimes,
      clientes_ativos: ativos.c, pre_cadastros: pre.c, vencem_7_dias: semana.c, sst, avisos_sistema: await avisosSistema()});
  } catch(e) { res.status(500).json({erro: e.message}); }
});
// OBRIGAÇÕES RECORRENTES — regras em services/prazos.js
router.post('/obrigacoes/gerar-mes', async (req, res) => {
  try {
    const mes = Number(req.body.mes), ano = Number(req.body.ano);
    if (!(mes >= 1 && mes <= 12) || !(ano >= 2020 && ano <= 2100)) return res.status(400).json({erro:'Competência inválida'});
    // mes/ano = COMPETÊNCIA; os vencimentos caem no mês seguinte
    const competencia = `${String(mes).padStart(2,'0')}/${ano}`;
    const clientes = await all('SELECT * FROM clientes WHERE ativo=1 AND COALESCE(pre_cadastro,0)=0');
    let criadas = 0, ignoradas = 0;
    for (const c of clientes) {
      const r = await criarObrigacoesCliente(c, mes, ano);
      criadas += r.criadas; ignoradas += r.ignoradas;
    }
    res.json({ mensagem: `✅ ${criadas} obrigações criadas para ${competencia}`, criadas, ignoradas, clientes: clientes.length });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// Referência das regras (tela "Obrigações")
router.get('/obrigacoes/referencia', (req, res) => res.json(prazos.referencia()));

// LIMPAR DUPLICATAS — mantém a melhor (concluída, com recibo ou documento) e cria a trava contra novas repetições
router.post('/tarefas/limpar-duplicatas', async (req, res) => {
  try {
    const r = await removerDuplicatas();
    const idx = await criarIndicesUnicos();
    res.json({mensagem: `✅ ${r.tarefas} tarefa(s) e ${r.financeiro} honorário(s) repetidos removidos${idx.tarefas ? ' · trava contra repetição ativa' : ''}`, removidas: r.tarefas});
  } catch(e) { res.status(500).json({erro: e.message}); }
});
// EXPORTAR CSV
router.get('/exportar/csv', async (req, res) => {
  try {
    const tarefas = await all(`SELECT t.id,t.nome,c.codigo,c.nome as cliente,t.regime,to_char(t.vencimento,'DD/MM/YYYY') AS vencimento,t.status,
        to_char(t.entrega_em,'DD/MM/YYYY') AS entrega_em,t.entrega_recibo,t.responsavel,t.competencia,t.observacoes
      FROM tarefas t JOIN clientes c ON t.cliente_id=c.id AND c.ativo=1 ORDER BY t.vencimento ASC, c.nome`);
    const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = 'ID;Obrigação;Nº;Cliente;Regime;Competência;Vencimento;Status;Entregue em;Recibo;Responsável;Observações\n';
    const rows = tarefas.map(t => [t.id, q(t.nome), t.codigo || '', q(t.cliente), q(t.regime), q(t.competencia), t.vencimento, q(t.status), t.entrega_em || '', q(t.entrega_recibo), q(t.responsavel), q(t.observacoes)].join(';')).join('\n');
    res.setHeader('Content-Type','text/csv; charset=utf-8');
    res.setHeader('Content-Disposition','attachment; filename="obrigacoes.csv"');
    res.send('\uFEFF'+header+rows);
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// NOTAS FISCAIS (SEFAZ - Distribuição DFe)
router.post('/clientes/:id/certificado', async (req, res) => {
  try {
    const { pfxBase64, senha } = req.body;
    const cliente = await get('SELECT id, cnpj FROM clientes WHERE id=?', [req.params.id]);
    if (!cliente) return res.status(404).json({erro:'Cliente não encontrado'});
    if (!cliente.cnpj) return res.status(400).json({erro:'Cadastre o CNPJ do cliente antes de vincular o certificado'});
    await sefaz.salvarCertificado(cliente.id, pfxBase64, senha);
    res.json({mensagem:'Certificado vinculado com sucesso'});
  } catch(e) { res.status(400).json({erro: e.message}); }
});

router.get('/clientes/:id/certificado', async (req, res) => {
  try {
    const cert = await get('SELECT id, ultimo_nsu, ultima_sincronizacao, criado_em FROM certificados_digitais WHERE cliente_id=?', [req.params.id]);
    res.json(cert || null);
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.delete('/clientes/:id/certificado', async (req, res) => {
  try {
    await run('DELETE FROM certificados_digitais WHERE cliente_id=?', [req.params.id]);
    res.json({mensagem:'Certificado removido'});
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/clientes/:id/notas/sincronizar', async (req, res) => {
  try {
    const cliente = await get('SELECT id, nome, cnpj, uf FROM clientes WHERE id=?', [req.params.id]);
    if (!cliente) return res.status(404).json({erro:'Cliente não encontrado'});
    const resultado = await sefaz.sincronizarNotas(cliente);
    res.json(resultado);
  } catch(e) { res.status(400).json({erro: e.message}); }
});

router.get('/clientes/:id/notas', async (req, res) => {
  try {
    const notas = await all('SELECT * FROM notas_fiscais WHERE cliente_id=? ORDER BY data_emissao DESC', [req.params.id]);
    const total = notas.reduce((s,n)=> s + Number(n.valor||0), 0);
    res.json({ quantidade: notas.length, total, notas });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// OPÇÕES ANUAIS — Simples Nacional + IBS/CBS
const OPC_CAMPOS = {
  simples_status: v => opc.STATUS[v] || v,
  ibs_cbs: v => ({ 'Regular':'Híbrido · CBS/IBS por fora', 'Dentro do Simples':'Puro · CBS/IBS por dentro', 'A definir':'Falta decidir', 'MEI':'MEI', 'Associação':'Associação' }[v] || v),
  decisao: v => ({ 'A decidir':'A confirmar', 'Manter no Regular':'Confirmada', 'Cancelar opção':'Confirmada' }[v] || v),
  pendencia: v => v || '(sem pendência)', pendencia_orgao: v => v || '—',
  protocolo: v => v || '—', incluido_em: v => String(v).split('T')[0]
};
const OPC_ROTULO = { simples_status:'Opção Simples', ibs_cbs:'Opção', decisao:'Confirmação', pendencia:'Pendência', pendencia_orgao:'Órgão', protocolo:'Protocolo', incluido_em:'Data de inclusão' };

async function histOpcao(opcaoId, descricao) {
  await run('INSERT INTO opcoes_historico (opcao_id, descricao) VALUES (?,?) RETURNING id', [opcaoId, descricao]);
}

// Localiza o cliente pelo id, CNPJ ou nome exato; se não existir, cria pré-cadastro
async function clienteParaOpcao({ cliente_id, nome, cnpj, regime, uf, email }) {
  if (cliente_id) return { id: Number(cliente_id), criado: false };
  const cnpjNum = normCnpj(cnpj);
  if (cnpjNum.length === 14) {
    const c = await get(`SELECT id FROM clientes WHERE ativo=1 AND regexp_replace(upper(COALESCE(cnpj,'')),'[^0-9A-Z]','','g')=?`, [cnpjNum]);
    if (c) return { id: c.id, criado: false };
  }
  const porNome = await get(`SELECT id FROM clientes WHERE ativo=1 AND lower(trim(nome))=lower(trim(?))`, [nome]);
  if (porNome) return { id: porNome.id, criado: false };
  // Apelido que aparece dentro de um único nome cadastrado (ex.: "Kauex" → "KAUEX COMERCIO LTDA")
  const termo = String(nome).trim();
  if (termo.length >= 3) {
    const parecidos = await all(`SELECT id FROM clientes WHERE ativo=1 AND nome ILIKE ? LIMIT 2`, ['%' + termo.replace(/[%_]/g, '') + '%']);
    if (parecidos.length === 1) return { id: parecidos[0].id, criado: false };
  }
  const r = await run(`INSERT INTO clientes (nome,cnpj,regime,email,uf,pre_cadastro) VALUES (?,?,?,?,?,1) RETURNING id`,
    [nome.trim(), cnpj||'', regime||'Simples Nacional', email||'', uf||'']);
  return { id: r.lastID, criado: true };
}

async function incluirNaCampanha(ano, dados) {
  const cli = await clienteParaOpcao(dados);
  const existe = await get('SELECT id FROM opcoes_regime WHERE cliente_id=? AND ano=?', [cli.id, ano]);
  if (existe) return { id: existe.id, ja_existia: true, pre_cadastro_criado: false };
  const r = await run(`INSERT INTO opcoes_regime (cliente_id, ano, simples_status, ibs_cbs, pendencia) VALUES (?,?,?,?,?) RETURNING id`,
    [cli.id, ano, dados.simples_status || 'nao_iniciada', dados.ibs_cbs || 'A definir', dados.pendencia || null]);
  await histOpcao(r.lastID, cli.criado ? 'Incluído na campanha (pré-cadastro criado em Clientes)' : 'Incluído na campanha');
  return { id: r.lastID, ja_existia: false, pre_cadastro_criado: cli.criado };
}

router.get('/opcoes', async (req, res) => {
  try {
    const ano = Number(req.query.ano) || new Date().getFullYear() + 1;
    const linhas = (await opc.listarCampanha(ano)).map(l => ({
      ...l, prazo_pendencia: opc.STATUS_COM_PENDENCIA.includes(l.simples_status) ? opc.prazoPendencia(l.incluido_em, ano) : null
    }));
    res.json({ ano, datas: opc.datasCampanha(ano), status: opc.STATUS, linhas, alertas: opc.montarAlertas(linhas, ano) });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.post('/opcoes', async (req, res) => {
  try {
    const ano = Number(req.body.ano) || new Date().getFullYear() + 1;
    if (!req.body.cliente_id && !(req.body.nome||'').trim()) return res.status(400).json({erro:'Informe o nome do cliente'});
    const r = await incluirNaCampanha(ano, req.body);
    if (r.ja_existia) return res.status(409).json({erro:'Esse cliente já está na campanha', id: r.id});
    res.json(r);
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// Vários nomes de uma vez (um por linha) com a mesma situação inicial
router.post('/opcoes/lote', async (req, res) => {
  try {
    const ano = Number(req.body.ano) || new Date().getFullYear() + 1;
    const nomes = (req.body.nomes||[]).map(n => String(n).trim()).filter(Boolean);
    let incluidos = 0, pre = 0, repetidos = 0;
    for (const nome of nomes) {
      const r = await incluirNaCampanha(ano, { nome, simples_status: req.body.simples_status, ibs_cbs: req.body.ibs_cbs });
      if (r.ja_existia) repetidos++; else incluidos++;
      if (r.pre_cadastro_criado) pre++;
    }
    res.json({ incluidos, pre_cadastros: pre, repetidos });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// Traz todos os clientes do Simples Nacional que ainda não estão na campanha
router.post('/opcoes/importar-simples', async (req, res) => {
  try {
    const ano = Number(req.body.ano) || new Date().getFullYear() + 1;
    const cls = await all(`SELECT id FROM clientes WHERE ativo=1 AND regime='Simples Nacional'
      AND id NOT IN (SELECT cliente_id FROM opcoes_regime WHERE ano=?)`, [ano]);
    for (const c of cls) await incluirNaCampanha(ano, { cliente_id: c.id });
    res.json({ incluidos: cls.length });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

router.get('/opcoes/:id/historico', async (req, res) => {
  try { res.json(await all('SELECT * FROM opcoes_historico WHERE opcao_id=? ORDER BY criado_em DESC', [req.params.id])); }
  catch(e) { res.status(500).json({erro: e.message}); }
});

router.put('/opcoes/:id', async (req, res) => {
  try {
    const atual = await get(`SELECT o.*, to_char(o.incluido_em,'YYYY-MM-DD') AS incluido_em, c.nome AS cliente_nome, c.cnpj FROM opcoes_regime o JOIN clientes c ON c.id=o.cliente_id WHERE o.id=?`, [req.params.id]);
    if (!atual) return res.status(404).json({erro:'Registro não encontrado'});
    const b = req.body, mud = [];
    for (const k of Object.keys(OPC_CAMPOS)) {
      if (b[k] === undefined) continue;
      const antes = atual[k] ?? '';
      const depois = b[k] ?? '';
      if (String(antes) !== String(depois)) mud.push(`${OPC_ROTULO[k]}: ${OPC_CAMPOS[k](antes)} → ${OPC_CAMPOS[k](depois)}`);
    }
    await run(`UPDATE opcoes_regime SET simples_status=?, pendencia=?, pendencia_orgao=?, ibs_cbs=?, decisao=?, protocolo=?, incluido_em=?, atualizado_em=CURRENT_TIMESTAMP WHERE id=?`,
      [b.simples_status ?? atual.simples_status, b.pendencia ?? atual.pendencia, b.pendencia_orgao ?? atual.pendencia_orgao,
       b.ibs_cbs ?? atual.ibs_cbs, b.decisao ?? atual.decisao, b.protocolo ?? atual.protocolo, b.incluido_em || atual.incluido_em, req.params.id]);
    // Nome e CNPJ ficam no cadastro do cliente
    if ((b.nome && b.nome.trim() !== atual.cliente_nome) || (b.cnpj !== undefined && b.cnpj !== (atual.cnpj||''))) {
      await run('UPDATE clientes SET nome=?, cnpj=? WHERE id=?', [(b.nome||atual.cliente_nome).trim(), b.cnpj ?? atual.cnpj, atual.cliente_id]);
      if (b.nome && b.nome.trim() !== atual.cliente_nome) mud.push(`Nome: ${atual.cliente_nome} → ${b.nome.trim()}`);
      if (b.cnpj !== undefined && b.cnpj !== (atual.cnpj||'')) mud.push('CNPJ: ' + (b.cnpj || '(removido)'));
    }
    for (const m of mud) await histOpcao(req.params.id, m);
    res.json({ mensagem:'Alterações salvas', alteracoes: mud.length });
  } catch(e) { res.status(500).json({erro: e.message}); }
});

// Tira da campanha (o cliente continua cadastrado)
router.delete('/opcoes/:id', async (req, res) => {
  try { await run('DELETE FROM opcoes_regime WHERE id=?', [req.params.id]); res.json({mensagem:'Removido da campanha'}); }
  catch(e) { res.status(500).json({erro: e.message}); }
});

// ---- SEGURANÇA E BACKUP ----
const bcryptCompare = (s, h) => new Promise(ok => bcrypt.compare(s, h, (e, r) => ok(!e && r)));
async function lerConfig(chave) { return (await get('SELECT valor FROM config_sistema WHERE chave=?', [chave]))?.valor || null; }
async function gravarConfig(chave, valor) {
  await run(`INSERT INTO config_sistema (chave, valor, atualizado_em) VALUES (?,?,CURRENT_TIMESTAMP)
             ON CONFLICT (chave) DO UPDATE SET valor=EXCLUDED.valor, atualizado_em=CURRENT_TIMESTAMP`, [chave, valor]);
}
async function statusSeguranca(req) {
  const certs = await get('SELECT COUNT(*)::int AS c FROM certificados_digitais');
  const ultimoBackup = await lerConfig('ultimo_backup');
  const diasBackup = ultimoBackup ? Math.floor((Date.parse(hojeBR()) - Date.parse(ultimoBackup.slice(0, 10))) / 86400000) : null;
  const usuarios = await all('SELECT id, email, senha FROM usuarios');
  let senhaPadrao = false;
  for (const u of usuarios) if (await bcryptCompare('admin123', u.senha)) senhaPadrao = true;
  const tam = await get(`SELECT pg_database_size(current_database())::bigint AS b`).catch(() => null);
  const docs = await get(`SELECT COUNT(*)::int AS c, COALESCE(SUM(tamanho),0)::bigint AS b FROM documentos`).catch(() => null);
  const rot = await get(`SELECT to_char(ultimo_dia,'YYYY-MM-DD') AS dia, ultimo_resultado FROM rotinas WHERE nome='diaria'`).catch(() => null);
  const indices = await all(`SELECT indexname FROM pg_indexes WHERE indexname IN ('tarefas_unica_idx','financeiro_unico_idx')`);
  return {
    chave_certificados: sefaz.origemChave(),          // CERT_MASTER_KEY | SESSION_SECRET | padrao
    session_secret: !!process.env.SESSION_SECRET,
    certificados: certs ? certs.c : 0,
    senha_padrao: senhaPadrao,
    ultimo_backup: ultimoBackup, dias_sem_backup: diasBackup,
    banco_mb: tam ? Math.round(Number(tam.b) / 1048576) : null,
    documentos: docs ? docs.c : 0, documentos_mb: docs ? Math.round(Number(docs.b) / 1048576) : null,
    rotina_diaria: rot || null,
    trava_repetidos: indices.length === 2,
    email: meioDeEnvio(),
  };
}
// Avisos curtos para o Dashboard (guardados por 10 minutos: a conferência da senha é lenta de propósito)
let cacheAvisos = { em: 0, lista: [] };
async function avisosSistema() {
  if (Date.now() - cacheAvisos.em < 10 * 60 * 1000) return cacheAvisos.lista;
  try {
    const s = await statusSeguranca();
    const av = [];
    // (senha padrão já tem um aviso próprio no topo de todas as telas)
    if (s.chave_certificados !== 'CERT_MASTER_KEY' && s.certificados > 0) av.push({ nivel: 'critico', texto: 'Os certificados A1 estão protegidos por uma chave fraca. Crie a variável CERT_MASTER_KEY no Render (veja Configurações > Segurança).' });
    if (s.dias_sem_backup === null) av.push({ nivel: 'atencao', texto: 'Nenhum backup baixado ainda. Baixe um em Configurações > Segurança e backup.' });
    else if (s.dias_sem_backup > 7) av.push({ nivel: 'atencao', texto: `Último backup há ${s.dias_sem_backup} dias. Baixe um novo em Configurações > Segurança e backup.` });
    cacheAvisos = { em: Date.now(), lista: av };
    return av;
  } catch (e) { return []; }
}
router.get('/seguranca', async (req, res) => {
  try { res.json(await statusSeguranca(req)); }
  catch(e) { res.status(500).json({erro: e.message}); }
});

// Backup completo em JSON (todas as tabelas, menos sessões). ?docs=1 inclui o conteúdo dos documentos (arquivo maior).
// Os certificados A1 saem como estão no banco: criptografados.
router.get('/backup', async (req, res) => {
  try {
    const comDocs = req.query.docs === '1';
    const tabelas = (await all(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name`))
      .map(t => t.table_name).filter(t => t !== 'sessoes');
    const nome = `contafacil-backup-${hojeBR()}${comDocs ? '-com-documentos' : ''}.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${nome}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.write(`{"sistema":"ContaFácil","gerado_em":${JSON.stringify(new Date().toISOString())},"com_documentos":${comDocs},"tabelas":{`);
    let primeira = true;
    for (const t of tabelas) {
      res.write(`${primeira ? '' : ','}${JSON.stringify(t)}:[`);
      primeira = false;
      const ident = '"' + t.replace(/"/g, '""') + '"';
      const cols = (await all(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=? ORDER BY ordinal_position`, [t])).map(c => c.column_name);
      const sel = cols.map(c => (t === 'documentos' && c === 'conteudo')
        ? (comDocs ? `encode("conteudo",'base64') AS "conteudo"` : `NULL AS "conteudo"`)
        : '"' + c.replace(/"/g, '""') + '"').join(', ');
      // Em blocos de 500 linhas para não estourar a memória do servidor
      for (let off = 0; ; off += 500) {
        const r = await pool.query(`SELECT ${sel} FROM ${ident} ORDER BY 1 LIMIT 500 OFFSET ${off}`);
        r.rows.forEach((row, i) => res.write((off + i ? ',' : '') + JSON.stringify(row)));
        if (r.rows.length < 500) break;
      }
      res.write(']');
    }
    res.end('}}');
    await gravarConfig('ultimo_backup', new Date().toISOString());
    cacheAvisos.em = 0;
  } catch(e) {
    if (!res.headersSent) res.status(500).json({erro: e.message}); else res.end();
  }
});

router.limparAvisos = () => { cacheAvisos.em = 0; };
module.exports = router;
