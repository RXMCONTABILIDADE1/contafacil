// Regras de prazo da campanha anual de opções (Simples Nacional + IBS/CBS)
const { run, get, all } = require('../db/database');

const STATUS = {
  nao_iniciada: 'Não iniciada',
  solicitada: 'Aguardando análise',
  pendencia: 'Pendência aberta',
  pendencia_cliente: 'Pendência enviada ao cliente',
  deferida: 'Deferida',
  indeferida: 'Indeferida'
};
const STATUS_COM_PENDENCIA = ['pendencia', 'pendencia_cliente'];
const DIAS_PENDENCIA = 26;

function iso(d) { return d.toISOString().split('T')[0]; }
function soData(v) { return (v instanceof Date ? iso(v) : String(v)).split('T')[0]; }

// Datas-chave da campanha para o ano-calendário `ano` (ex.: 2027 → prazos em 2026)
function datasCampanha(ano) {
  const a = Number(ano) - 1;
  return {
    prazoOpcao: `${a}-09-30`,
    limitePendencia: `${a}-10-30`,
    decisao: `${a}-11-20`
  };
}

// Prazo de regularização: inclusão + 26 dias, nunca depois de 30/10
function prazoPendencia(incluidoEm, ano) {
  const d = new Date(soData(incluidoEm) + 'T12:00:00');
  d.setDate(d.getDate() + DIAS_PENDENCIA);
  const calc = iso(d);
  const lim = datasCampanha(ano).limitePendencia;
  return calc > lim ? lim : calc;
}

function diasAte(dataIso) {
  const hoje = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  hoje.setHours(12, 0, 0, 0);
  return Math.round((new Date(dataIso + 'T12:00:00') - hoje) / 86400000);
}

function montarAlertas(todas, ano) {
  // MEI e Associação não fazem opção pelo Simples: ficam fora das pendências e avisos
  const linhas = todas.filter(l => l.ibs_cbs !== 'MEI' && l.ibs_cbs !== 'Associação');
  const dc = datasCampanha(ano);
  const alertas = [];
  const semOpcao = linhas.filter(l => l.simples_status === 'nao_iniciada');
  const dOp = diasAte(dc.prazoOpcao);
  if (semOpcao.length && dOp >= 0)
    alertas.push({ nivel: dOp <= 5 ? 'critico' : 'atencao', data: dc.prazoOpcao, dias: dOp,
      texto: `${semOpcao.length} cliente(s) sem opção feita: ${semOpcao.map(l => l.cliente_nome).join(', ')}` });
  linhas.filter(l => STATUS_COM_PENDENCIA.includes(l.simples_status)).forEach(l => {
    const pz = prazoPendencia(l.incluido_em, ano), d = diasAte(pz);
    alertas.push({ nivel: d <= 5 ? 'critico' : 'atencao', data: pz, dias: d, opcao_id: l.id,
      texto: `${l.cliente_nome}: regularizar pendência${l.pendencia ? ' (' + l.pendencia + ')' : ''}` });
  });
  const aConfirmar = linhas.filter(l => l.ibs_cbs !== 'A definir' && l.decisao === 'A decidir');
  const dDec = diasAte(dc.decisao);
  if (aConfirmar.length)
    alertas.push({ nivel: dDec < 0 || dDec <= 10 ? 'critico' : 'info', data: dc.decisao, dias: dDec, tipo: 'confirmacao',
      texto: `${aConfirmar.length} cliente(s) com a opção a confirmar: ${aConfirmar.map(l => l.cliente_nome).join(', ')}` });
  const semIbs = linhas.filter(l => l.ibs_cbs === 'A definir');
  if (semIbs.length)
    alertas.push({ nivel: 'atencao', data: dc.prazoOpcao, dias: dOp,
      texto: `${semIbs.length} cliente(s) ainda sem decidir entre puro e híbrido: ${semIbs.map(l => l.cliente_nome).join(', ')}` });
  return alertas.sort((a, b) => a.data.localeCompare(b.data));
}

async function listarCampanha(ano) {
  return all(`SELECT o.*, to_char(o.incluido_em,'YYYY-MM-DD') AS incluido_em, c.nome AS cliente_nome, c.codigo AS cliente_codigo, c.regime AS cliente_regime, c.cnpj, c.pre_cadastro
              FROM opcoes_regime o JOIN clientes c ON c.id = o.cliente_id
              WHERE o.ano = ? AND c.ativo = 1 ORDER BY c.nome`, [ano]);
}

// Roda uma vez por dia (rotina diária): avisa quando faltam 5, 1 ou 0 dias (e 10 dias para a confirmação).
// Usa faixas ("faltam 5 dias ou menos") para não perder o aviso se o servidor estiver dormindo no dia exato.
async function gerarNotificacoesOpcoes() {
  const hoje = new Date();
  const anos = [hoje.getFullYear() + 1, hoje.getFullYear()];
  for (const ano of anos) {
    const linhas = await listarCampanha(ano);
    if (!linhas.length) continue;
    for (const a of montarAlertas(linhas, ano)) {
      if (a.dias < 0) continue;
      const marcos = a.tipo === 'confirmacao' ? [10, 5, 1, 0] : [5, 1, 0];
      const faixa = marcos.filter(m => a.dias <= m).pop();
      if (faixa === undefined) continue;
      const titulo = `Opções ${ano}: ${faixa === 0 ? 'vence HOJE' : faixa === 1 ? 'vence amanhã' : 'faltam ' + faixa + ' dias ou menos'} (${String(a.data).split('-').reverse().join('/')})`;
      const ja = await get(`SELECT id FROM notificacoes WHERE titulo=?`, [titulo]);
      if (!ja) await run(`INSERT INTO notificacoes (titulo, mensagem, tipo) VALUES (?,?,?) RETURNING id`, [titulo, a.texto, 'alerta']);
    }
  }
}

module.exports = { STATUS, STATUS_COM_PENDENCIA, datasCampanha, prazoPendencia, montarAlertas, listarCampanha, gerarNotificacoesOpcoes };
